// Linea command language. One line per command; the same language is typed in
// the command bar, pasted into the Claude panel, or sent by Claude over the MCP
// bridge. Points: "x,y", relative "@dx,dy", polar "@len<angle". The "last
// point" is tracked across commands so Claude can chain relative moves.
import { Drawing, Entity, NewEntity, Pt, P, polar, arc3, bbox, transform, rad, norm360, dist, attribsFor, useBlocks } from "./model";
import { trimAt, extendAt, offsetAt, filletAt, explode, boundaryAt, closedLoops } from "./edit";
import { normPattern, patternNames } from "./hatch";
import { MODEL, parseScale, scaleLabel } from "./model";
import { STANDARD_LINETYPES, isContinuous, nearestLw, standardLinetype, LINEWEIGHTS } from "./linetype";
import { PAPERS, newLayout, addViewport, titleBlock, sheetSize, inSpace } from "./layout";

export interface CmdResult { ok: boolean; msg: string; added?: number[] }
export interface CmdContext { dwg: Drawing; last: Pt; selection: Set<number>; zoomExtents?: () => void; pickTol?: number; plot?: (args: string[]) => string; save?: (args: string[]) => string }

export const HELP = `Commands (points: x,y  @dx,dy  @len<angle):
  line p1 p2 [p3 ...]          polyline / pline p1 p2 ... [close]
  rect p1 p2                   rect p1 w h
  circle center r              arc center r startDeg endDeg   arc3 p1 p2 p3
  text p height "words" [rot]  dim p1 p2 [offset] [textHeight]
  point p                      polygon center radius sides [rotDeg]
  layer NAME [color] [off|on]  (makes it current; color = 1..255 AutoCAD index)
  move dx,dy  copy dx,dy  rotate center deg  scale base factor  mirror p1 p2   (act on selection)
  trim pick [pick ...]         extend pick       offset dist pick sidePoint     fillet radius pick1 pick2
  explode (selection)          hatch PATTERN [scale] [angle] (insidePoint | sel | p1 p2 p3 ...)
  block NAME basePoint [keep]  (selection becomes a block; redefining a name updates every insert)
  insert NAME p [scale | sx,sy] [rotDeg] [TAG=value ...]     blocks (list)     purge (unused blocks)
  attdef TAG p height ["prompt"] ["default"] [invisible]     (add before "block" to make fill-in fields)
  attedit TAG "value" (selected inserts)   select block NAME   explode (an insert -> its pieces)
     patterns: SOLID ANSI31 ANSI32 ANSI37 LINE NET CROSS DIAG
  linetype [NAME|bylayer]      ltscale N     lineweight [0.35|bylayer|default]   (for new objects)
     linetypes: CONTINUOUS DASHED HIDDEN CENTER PHANTOM DOT DASHDOT BORDER DIVIDE (+2 / X2 sizes)
  chprop linetype NAME | lineweight W | color N|bylayer | layer NAME | ltscale N   (selection)
  layer NAME ... lt=DASHED lw=0.5 noplot|plot
  layout [NAME|model]   layout new [NAME] [A3] [portrait]   layout delete|rename|paper ...
  mview [corner1 corner2] [1:50] [center x,y]   vpscale 1:50   vplock on|off   vpcenter x,y   (in a layout)
  titleblock ["project"] ["sheet title"] ["sheet no"] ["drawn by"]     save [r12]
  plot [display|extents|window x0,y0 x1,y1] [A4|A3|A2|A1|A0|LETTER|TABLOID|ANSI-C|ANSI-D] [fit|1:100] [portrait|landscape] ["title"]  (PDF)
  plot layout NAME   (a layout sheet at 1:1; plain plot in a layout tab prints that sheet)
  select all | layer NAME | last | none     delete      erase all
  units mm|cm|m|in|ft          zoom extents (ze)   undo   redo   help
AutoLISP (command line or LISP tab): (expressions)   appload   !variable   NAME of a loaded (defun c:NAME ...)`;

/** Split a command line, keeping quoted strings together. */
export function tokenize(s: string): string[] {
  const out: string[] = []; const re = /"([^"]*)"|'([^']*)'|(\S+)/g; let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export function parsePoint(tok: string, last: Pt): Pt | null {
  let t = tok.trim(); let rel = false;
  if (t.startsWith("@")) { rel = true; t = t.slice(1); }
  const pol = t.match(/^(-?[\d.eE+-]+)<(-?[\d.eE+-]+)$/);
  if (pol) { const p = polar(rel ? last : P(0, 0), parseFloat(pol[1]), parseFloat(pol[2])); return p; }
  const xy = t.split(",").map(Number);
  if (xy.length < 2 || xy.some(isNaN)) return null;
  return rel ? P(last.x + xy[0], last.y + xy[1]) : P(xy[0], xy[1]);
}

export function runLine(ctx: CmdContext, line: string): CmdResult {
  const toks = tokenize(line.trim());
  if (!toks.length || toks[0].startsWith("#")) return { ok: true, msg: "" };
  const cmd = toks[0].toLowerCase(); const args = toks.slice(1);
  const { dwg } = ctx; useBlocks(dwg);
  const pts = (list: string[]) => {
    const out: Pt[] = [];
    for (const a of list) { const p = parsePoint(a, ctx.last); if (!p) throw new Error(`bad point "${a}"`); out.push(p); ctx.last = p; }
    return out;
  };
  const n = (s: string | undefined, name: string) => { const v = Number(s); if (s === undefined || isNaN(v)) throw new Error(`${cmd}: need ${name}`); return v; };
  const added: number[] = [];
  const tol = () => { if (ctx.pickTol) return ctx.pickTol; const b = bbox(dwg.entities); return b ? Math.max(Math.hypot(b.x1 - b.x0, b.y1 - b.y0) / 200, 1e-6) : 1; };
  const add = (e: NewEntity, drawn = true) => { const ent = drawn ? dwg.draw(e) : dwg.add(e); added.push(ent.id); return ent; };
  const sel = () => { const s = [...ctx.selection].map((id) => dwg.get(id)).filter(Boolean) as Entity[]; if (!s.length) throw new Error(`${cmd}: nothing selected (use "select all" or click objects)`); return s; };
  const replaceSel = (fn: (e: Entity) => Entity, keep: boolean) => {
    const out = sel().map(fn);
    if (!keep) dwg.remove(new Set(out.map((e) => e.id)));
    ctx.selection.clear();
    for (const e of out) { const { id, ...rest } = e; const ne = add(rest as NewEntity, false); ctx.selection.add(ne.id); }
  };

  try {
    switch (cmd) {
      case "help": case "?": return { ok: true, msg: HELP };
      case "line": case "l": {
        const p = pts(args); if (p.length < 2) throw new Error("line: need 2+ points");
        dwg.checkpoint(); for (let i = 0; i < p.length - 1; i++) add({ type: "line", a: p[i], b: p[i + 1] }); break;
      }
      case "pline": case "polyline": case "pl": {
        const closed = args.some((a) => /^(c|close|closed)$/i.test(a));
        const p = pts(args.filter((a) => !/^(c|close|closed)$/i.test(a))); if (p.length < 2) throw new Error("pline: need 2+ points");
        dwg.checkpoint(); add({ type: "poly", pts: p, closed }); break;
      }
      case "rect": case "rectangle": case "rec": {
        const a = pts([args[0]])[0]; let b: Pt;
        if (args.length >= 3 && !args[1].includes(",")) b = P(a.x + n(args[1], "width"), a.y + n(args[2], "height"));
        else b = pts([args[1]])[0];
        dwg.checkpoint(); add({ type: "poly", pts: [a, P(b.x, a.y), b, P(a.x, b.y)], closed: true }); ctx.last = b; break;
      }
      case "circle": case "c": { const c = pts([args[0]])[0]; dwg.checkpoint(); add({ type: "circle", c, r: Math.abs(n(args[1], "radius")) }); break; }
      case "arc": case "a": {
        const c = pts([args[0]])[0]; dwg.checkpoint();
        add({ type: "arc", c, r: n(args[1], "radius"), start: norm360(n(args[2], "start angle")), end: norm360(n(args[3], "end angle")) }); break;
      }
      case "arc3": { const p = pts(args.slice(0, 3)); const a = arc3(p[0], p[1], p[2]); if (!a) throw new Error("arc3: points are in a line"); dwg.checkpoint(); add({ type: "arc", ...a }); break; }
      case "text": case "t": {
        const p = pts([args[0]])[0]; dwg.checkpoint();
        add({ type: "text", p, h: n(args[1], "height"), text: args[2] ?? "", rot: Number(args[3] ?? 0) || 0 }); break;
      }
      case "dim": case "dimension": {
        const [a, b] = pts(args.slice(0, 2)); dwg.checkpoint();
        const off = args[2] !== undefined ? n(args[2], "offset") : dist(a, b) * 0.12 + 5;
        add({ type: "dim", a, b, off, h: args[3] !== undefined ? n(args[3], "text height") : Math.max(2.5, dist(a, b) / 40) }); break;
      }
      case "point": case "po": { const p = pts([args[0]])[0]; dwg.checkpoint(); add({ type: "point", p }); break; }
      case "polygon": case "pol": {
        const c = pts([args[0]])[0]; const r = n(args[1], "radius"), k = Math.round(n(args[2], "sides")), r0 = Number(args[3] ?? 90);
        if (k < 3) throw new Error("polygon: 3+ sides");
        dwg.checkpoint(); add({ type: "poly", pts: Array.from({ length: k }, (_, i) => polar(c, r, r0 + (360 * i) / k)), closed: true }); break;
      }
      case "layer": case "la": {
        if (!args[0]) return { ok: true, msg: "Layers: " + dwg.layers.map((l) => `${l.name}(${l.color}${l.visible ? "" : ",off"})`).join(", ") + ` · current: ${dwg.current}` };
        dwg.checkpoint(); const l = dwg.layer(args[0]);
        for (const a of args.slice(1)) {
          const kv = a.match(/^(lt|linetype|lw|lineweight)=(.+)$/i);
          if (kv && /^l(t|inetype)$/i.test(kv[1])) l.lt = isContinuous(kv[2]) ? undefined : useLinetype(dwg, kv[2]);
          else if (kv) l.lw = lwArg(kv[2]) ?? undefined;
          else if (/^noplot$/i.test(a)) l.plot = false; else if (/^plot$/i.test(a)) delete l.plot;
          else if (/^off$/i.test(a)) l.visible = false; else if (/^on$/i.test(a)) l.visible = true; else if (!isNaN(Number(a))) l.color = Math.max(1, Math.min(255, Number(a)));
        }
        dwg.current = l.name; return { ok: true, msg: `Current layer: ${l.name}` };
      }
      case "block": case "b": case "-block": {
        const name = args[0]; if (!name) throw new Error("block: need a name, then the base point");
        if (!/^[^<>/\\":;?*|,=`]{1,255}$/.test(name) || name.startsWith("*")) throw new Error(`block: "${name}" isn't a usable block name`);
        const base = pts([args[1] ?? "0,0"])[0]; const s = sel();
        const refs = (n: string, seen = new Set<string>()): boolean => { if (n === name) return true; if (seen.has(n)) return false; seen.add(n); return (dwg.blocks[n]?.ents ?? []).some((x) => x.type === "insert" && refs(x.name, seen)); };
        if (s.some((e) => e.type === "insert" && refs(e.name))) throw new Error(`block: "${name}" can't contain itself`);
        const keep = args.slice(2).some((a) => /^keep$/i.test(a));
        dwg.checkpoint();
        const redefined = !!dwg.blocks[name];
        dwg.defineBlock({ name, base, ents: s.map((e, i) => ({ ...structuredClone(e), id: -(i + 1) })) });
        if (!keep) {
          dwg.remove(new Set(s.map((e) => e.id))); ctx.selection.clear();
          const ins = add({ type: "insert", name, p: base, sx: 1, sy: 1, rot: 0, attribs: [] });
          if (ins.type === "insert") ins.attribs = attribsFor(dwg.blocks[name], ins);
          ctx.selection.add(ins.id);
        }
        return { ok: true, msg: `${redefined ? "Redefined" : "Made"} block ${name} from ${s.length} object${s.length > 1 ? "s" : ""}`, added };
      }
      case "insert": case "i": case "-insert": case "ddinsert": {
        const name = args[0]; const def = name ? dwg.blocks[name] ?? Object.values(dwg.blocks).find((b) => b.name.toLowerCase() === name.toLowerCase()) : undefined;
        if (!def) throw new Error(name ? `insert: no block "${name}". Type blocks to list them.` : "insert: need a block name and a point");
        const p = pts([args[1] ?? "0,0"])[0]; const vals: Record<string, string> = {}; const rest: string[] = [];
        for (const a of args.slice(2)) { const m = a.match(/^([^=]+)=(.*)$/); if (m) vals[m[1].toUpperCase()] = m[2]; else rest.push(a); }
        let sx = 1, sy = 1;
        if (rest[0] !== undefined) { const sc = rest[0].split(",").map(Number); if (sc.some(isNaN) || sc.includes(0)) throw new Error("insert: scale is a number or sx,sy"); sx = sc[0]; sy = sc[1] ?? sc[0]; }
        const rot = rest[1] !== undefined ? n(rest[1], "rotation") : 0;
        dwg.checkpoint(); const ins = { p, sx, sy, rot: norm360(rot) };
        add({ type: "insert", name: def.name, ...ins, attribs: attribsFor(def, ins, vals) }); break;
      }
      case "attdef": case "att": {
        const tag = args[0]; if (!tag || /\s/.test(tag)) throw new Error("attdef: need a TAG (no spaces), a point and a height");
        const p = pts([args[1]])[0]; const h = n(args[2], "height"); const more = args.slice(3);
        const invisible = more.some((a) => /^invisible$/i.test(a)); const words = more.filter((a) => !/^invisible$/i.test(a));
        dwg.checkpoint(); add({ type: "text", p, h, text: words[1] ?? "", rot: 0, att: { tag: tag.toUpperCase(), prompt: words[0] ?? tag, ...(invisible ? { invisible } : {}) } }); break;
      }
      case "attedit": case "-attedit": case "eattedit": {
        const s = sel().filter((e) => e.type === "insert") as Extract<Entity, { type: "insert" }>[];
        if (!s.length) throw new Error("attedit: select block inserts first");
        if (!args[0]) return { ok: true, msg: s.map((e) => `${e.name}: ` + (e.attribs.map((a) => `${a.tag}=${a.value}`).join(", ") || "(no attributes)")).join("\n") };
        const tag = args[0].toUpperCase(); const val = args.slice(1).join(" ");
        const hits = s.filter((e) => e.attribs.some((a) => a.tag.toUpperCase() === tag)); if (!hits.length) throw new Error(`attedit: no attribute ${tag} on the selection`);
        dwg.checkpoint(); for (const e of hits) for (const a of e.attribs) if (a.tag.toUpperCase() === tag) a.value = val;
        return { ok: true, msg: `${tag} = ${val} on ${hits.length} insert${hits.length > 1 ? "s" : ""}` };
      }
      case "blocks": case "blist": {
        const uses = dwg.blockUses(); const list = Object.values(dwg.blocks).filter((b) => !b.anon);
        if (!list.length) return { ok: true, msg: "No blocks yet. Select objects and type: block NAME basePoint" };
        return { ok: true, msg: "Blocks: " + list.map((b) => { const at = b.ents.filter((x) => x.type === "text" && x.att).length; return `${b.name} (${uses[b.name] ?? 0} placed${at ? `, ${at} attribute${at > 1 ? "s" : ""}` : ""})`; }).join(", ") };
      }
      case "purge": case "pu": {
        // Keep anything still used, also through other blocks; repeat until nothing else drops.
        const before = Object.keys(dwg.blocks).length; dwg.checkpoint();
        for (;;) { const uses = dwg.blockUses(); const unused = Object.keys(dwg.blocks).filter((k) => !uses[k]); if (!unused.length) break; for (const k of unused) delete dwg.blocks[k]; }
        useBlocks(dwg); const gone = before - Object.keys(dwg.blocks).length;
        return { ok: true, msg: gone ? `Purged ${gone} unused block${gone > 1 ? "s" : ""}` : "Nothing to purge" };
      }
      case "select": case "sel": {
        ctx.selection.clear();
        const what = (args[0] ?? "all").toLowerCase();
        if (what === "all") dwg.entities.forEach((e) => ctx.selection.add(e.id));
        else if (what === "layer") dwg.entities.filter((e) => e.layer === args[1]).forEach((e) => ctx.selection.add(e.id));
        else if (what === "last") { const e = dwg.entities[dwg.entities.length - 1]; if (e) ctx.selection.add(e.id); }
        else if (what === "block") dwg.entities.filter((e) => e.type === "insert" && (!args[1] || e.name.toLowerCase() === args[1].toLowerCase())).forEach((e) => ctx.selection.add(e.id));
        return { ok: true, msg: `${ctx.selection.size} selected` };
      }
      case "delete": case "del": case "erase": case "e": {
        if (args[0] === "all") { dwg.checkpoint(); dwg.entities = []; ctx.selection.clear(); return { ok: true, msg: "Erased everything" }; }
        const s = sel(); dwg.checkpoint(); dwg.remove(new Set(s.map((e) => e.id))); ctx.selection.clear(); return { ok: true, msg: `Deleted ${s.length}` };
      }
      case "move": case "m": case "copy": case "co": case "cp": {
        const d = parsePoint(args[0] ?? "", P(0, 0)); if (!d) throw new Error(`${cmd}: need dx,dy`);
        dwg.checkpoint(); replaceSel((e) => transform(e, (p) => P(p.x + d.x, p.y + d.y)), cmd.startsWith("c")); break;
      }
      case "rotate": case "ro": {
        const c = pts([args[0]])[0]; const a = n(args[1], "angle"); const cs = Math.cos(rad(a)), sn = Math.sin(rad(a));
        dwg.checkpoint(); replaceSel((e) => transform(e, (p) => P(c.x + (p.x - c.x) * cs - (p.y - c.y) * sn, c.y + (p.x - c.x) * sn + (p.y - c.y) * cs), a), false); break;
      }
      case "scale": case "sc": {
        const c = pts([args[0]])[0]; const k = n(args[1], "factor");
        dwg.checkpoint(); replaceSel((e) => transform(e, (p) => P(c.x + (p.x - c.x) * k, c.y + (p.y - c.y) * k), 0, k), false); break;
      }
      case "mirror": case "mi": {
        const [a, b] = pts(args.slice(0, 2)); const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy || 1;
        const f = (p: Pt) => { const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / L; const fx = a.x + t * dx, fy = a.y + t * dy; return P(2 * fx - p.x, 2 * fy - p.y); };
        const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
        dwg.checkpoint();
        replaceSel((e) => {
          const m = transform(e, f);
          // Mirroring flips direction: angle t -> 2*ang - t, start and end swap.
          if (m.type === "arc" && e.type === "arc") { m.start = norm360(2 * ang - e.end); m.end = norm360(2 * ang - e.start); }
          if (m.type === "insert" && e.type === "insert") { m.rot = norm360(2 * ang - e.rot); m.sy = -e.sy; }
          return m;
        }, args.includes("keep"));
        break;
      }
      case "trim": case "tr": {
        const p = pts(args); if (!p.length) throw new Error("trim: give pick points on the pieces to cut away");
        dwg.checkpoint(); const msgs = p.map((q) => trimAt(dwg, q, tol())); if (msgs.every((m) => !m.ok)) { dwg.undo(); throw new Error(msgs[0].msg); }
        return { ok: true, msg: msgs.map((m) => m.msg).join("; ") };
      }
      case "extend": case "ex": {
        const p = pts(args); if (!p.length) throw new Error("extend: give a pick point near the end to extend");
        dwg.checkpoint(); const msgs = p.map((q) => extendAt(dwg, q, tol())); if (msgs.every((m) => !m.ok)) { dwg.undo(); throw new Error(msgs[0].msg); }
        return { ok: true, msg: msgs.map((m) => m.msg).join("; ") };
      }
      case "offset": case "o": {
        const d = n(args[0], "distance"); const [pk, sd] = pts(args.slice(1, 3)); if (!sd) throw new Error("offset: need distance, pick point and side point");
        dwg.checkpoint(); const r = offsetAt(dwg, d, pk, sd, tol()); if (!r.ok) { dwg.undo(); throw new Error(r.msg); } break;
      }
      case "fillet": case "f": {
        const r0 = n(args[0], "radius"); const [a, b] = pts(args.slice(1, 3)); if (!b) throw new Error("fillet: need radius and two pick points");
        dwg.checkpoint(); const r = filletAt(dwg, r0, a, b, tol()); if (!r.ok) { dwg.undo(); throw new Error(r.msg); } return { ok: true, msg: r.msg };
      }
      case "explode": case "x": { const s = sel(); dwg.checkpoint(); const ids = explode(dwg, new Set(s.map((e) => e.id))); ctx.selection.clear(); ids.forEach((i) => ctx.selection.add(i)); return { ok: true, msg: `explode: ${ids.length} pieces` }; }
      case "hatch": case "h": case "bh": {
        const pat = normPattern(args[0] ?? "ANSI31"); if (args[0] && !patternNames.includes(args[0].toUpperCase())) throw new Error(`hatch: patterns are ${patternNames.join(", ")}`);
        let i = 1; const nums: number[] = []; while (i < args.length && /^-?[\d.]+$/.test(args[i])) nums.push(Number(args[i++]));
        const rest = args.slice(i); let loops: Pt[][] | null = null;
        if (!rest.length || /^sel(ection)?$/i.test(rest[0])) { const ls = closedLoops(dwg, ctx.selection); if (!ls.length) throw new Error("hatch: select closed shapes, or give a point inside an area"); loops = ls.map((l) => l.ring); }
        else { const p = pts(rest); loops = p.length >= 3 ? [p] : boundaryAt(dwg, p[0]); if (!loops) throw new Error("hatch: no closed outline around that point"); }
        dwg.checkpoint(); add({ type: "hatch", loops, pattern: pat, scale: nums[0] ?? 1, angle: nums[1] ?? 0 }); break;
      }
      case "plot": case "pdf": { if (!ctx.plot) throw new Error("plot: not available here"); return { ok: true, msg: ctx.plot(args) }; }
      case "save": case "saveas": { if (!ctx.save) throw new Error("save: not available here"); return { ok: true, msg: ctx.save(args) }; }
      case "linetype": case "lt": case "ltype": {
        if (!args[0]) return { ok: true, msg: `Linetype for new objects: ${dwg.celtype ?? "ByLayer"}. Loaded: ${dwg.linetypes.map((l) => l.name).join(", ") || "none"}. Standard: ${STANDARD_LINETYPES.join(" ")}` };
        dwg.checkpoint(); dwg.celtype = /^bylayer$/i.test(args[0]) ? undefined : isContinuous(args[0]) ? "CONTINUOUS" : useLinetype(dwg, args[0]);
        return { ok: true, msg: `New objects: linetype ${dwg.celtype ?? "ByLayer"}` };
      }
      case "ltscale": case "lts": {
        if (!args[0]) return { ok: true, msg: `LTSCALE ${dwg.ltscale}` };
        const v = n(args[0], "a scale"); if (!(v > 0)) throw new Error("ltscale: must be more than 0");
        dwg.checkpoint(); dwg.ltscale = v; return { ok: true, msg: `LTSCALE ${v}` };
      }
      case "lineweight": case "lweight": case "lw": {
        if (!args[0]) return { ok: true, msg: `Lineweight for new objects: ${lwName(dwg.celweight)}. Standard: ${LINEWEIGHTS.join(" ")} mm` };
        const v = lwArg(args[0]); dwg.checkpoint(); dwg.celweight = v ?? undefined;
        return { ok: true, msg: `New objects: lineweight ${lwName(dwg.celweight)}` };
      }
      case "chprop": case "ch": {
        const s = sel(); const what = (args[0] ?? "").toLowerCase(), val = args[1];
        if (!val) throw new Error("chprop: linetype NAME | lineweight W | color N | layer NAME | ltscale N");
        dwg.checkpoint();
        for (const e of s) {
          if (/^(lt|linetype)$/.test(what)) { if (/^bylayer$/i.test(val)) delete e.lt; else e.lt = isContinuous(val) ? "CONTINUOUS" : useLinetype(dwg, val); }
          else if (/^(lw|lineweight)$/.test(what)) { const v = lwArg(val); if (v === null) delete e.lw; else e.lw = v; }
          else if (/^(c|color|colour)$/.test(what)) { if (/^bylayer$/i.test(val)) delete e.color; else e.color = Math.max(1, Math.min(255, n(val, "colour 1-255"))); }
          else if (/^(la|layer)$/.test(what)) { e.layer = dwg.layer(val).name; }
          else if (/^(lts|ltscale)$/.test(what)) { const v = n(val, "a scale"); if (v === 1) delete e.lts; else e.lts = v; }
          else throw new Error("chprop: linetype, lineweight, color, layer or ltscale");
        }
        return { ok: true, msg: `chprop: ${s.length} changed` };
      }
      case "layout": case "lo": {
        const sub = (args[0] ?? "").toLowerCase();
        if (!sub) return { ok: true, msg: `Layouts: ${[MODEL, ...dwg.layouts.map((l) => `${l.name} (${l.paper})`)].join(", ")} · showing ${dwg.space}` };
        if (sub === "new" || sub === "n") {
          let paper = "A3", orient: "landscape" | "portrait" = "landscape"; const name: string[] = [];
          for (const a of args.slice(1)) { if (PAPERS[a.toUpperCase()]) paper = a.toUpperCase(); else if (/^(portrait|landscape)$/i.test(a)) orient = a.toLowerCase() as typeof orient; else name.push(a); }
          dwg.checkpoint(); const L = newLayout(dwg, name.join(" ") || undefined, paper, orient); dwg.setSpace(L.name); ctx.selection.clear();
          return { ok: true, msg: `Layout ${L.name}: ${paper} ${orient}${L.ents.length || dwg.entities.some((e) => e.type === "vport") ? ", with a viewport and title block" : ""}` };
        }
        if (sub === "delete" || sub === "del") { const nm = args.slice(1).join(" ") || dwg.space; if (!dwg.layout(nm)) throw new Error(`layout: no layout called ${nm}`); dwg.checkpoint(); dwg.removeLayout(nm); ctx.selection.clear(); return { ok: true, msg: `Deleted layout ${nm}` }; }
        if (sub === "rename") { const [from, to] = args.length >= 3 ? [args[1], args[2]] : [dwg.space, args[1]]; const L = dwg.layout(from); if (!L || !to?.trim() || dwg.layout(to) || /^model$/i.test(to)) throw new Error("layout rename: OLD NEW (names must be new and not Model)"); dwg.checkpoint(); dwg.renameLayout(from, to); return { ok: true, msg: `Renamed ${from} to ${to}` }; }
        if (sub === "paper") {
          const L = dwg.layout(); if (!L) throw new Error("layout paper: switch to a layout first");
          const p = args.find((a) => PAPERS[a.toUpperCase()])?.toUpperCase() ?? L.paper; const o = args.some((a) => /^portrait$/i.test(a)) ? "portrait" : args.some((a) => /^landscape$/i.test(a)) ? "landscape" : L.h > L.w ? "portrait" : "landscape";
          dwg.checkpoint(); [L.w, L.h] = sheetSize(p, o); L.paper = p; L.pu = undefined; L.ox = L.oy = 0;
          if (dwg.entities.some((e) => e.layer === "TITLE")) titleBlock(dwg, L);
          return { ok: true, msg: `Layout ${L.name}: ${p} ${o}` };
        }
        if (!dwg.setSpace(args.join(" "))) throw new Error(`layout: no layout called ${args.join(" ")} (layout new NAME makes one)`);
        ctx.selection.clear(); return { ok: true, msg: `Showing ${dwg.space}` };
      }
      case "model": case "ms": dwg.setSpace(MODEL); ctx.selection.clear(); return { ok: true, msg: "Showing Model" };
      case "mview": case "mv": case "vport": case "viewport": {
        const L = dwg.layout(); if (!L) throw new Error(`${cmd}: switch to a layout first (layout new)`);
        let k: number | "fit" = "fit"; let view: Pt | undefined; const corners: string[] = [];
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (/^center$/i.test(a) && args[i + 1]) { view = parsePoint(args[++i], P(0, 0)) ?? undefined; continue; }
          if (/^fit$/i.test(a)) continue;
          if (/:/.test(a) || /x$/i.test(a)) { const v = parseScale(a, dwg.units); if (!v) throw new Error(`${cmd}: bad scale ${a} (use 1:50)`); k = v / (L.pu ?? 1); continue; }
          corners.push(a);
        }
        const c2 = corners.length >= 2 ? pts(corners.slice(0, 2)) : [];
        dwg.checkpoint(); const v = addViewport(dwg, L, c2[0], c2[1], k, view) as Extract<Entity, { type: "vport" }>;
        added.push(v.id); ctx.selection.clear(); ctx.selection.add(v.id);
        return { ok: true, msg: `Viewport at ${scaleLabel(v.k * (L.pu ?? 1), dwg.units)}`, added };
      }
      case "vpscale": case "vps": case "vplock": case "vpcenter": {
        const L = dwg.layout(); if (!L) throw new Error(`${cmd}: switch to a layout first`);
        const all = dwg.entities.filter((e) => e.type === "vport") as Extract<Entity, { type: "vport" }>[];
        const picked = all.filter((v) => ctx.selection.has(v.id)); const vs = picked.length ? picked : all.length === 1 ? all : [];
        if (!vs.length) throw new Error(`${cmd}: select a viewport first`);
        dwg.checkpoint();
        if (cmd === "vplock") { const on = !/^(off|no|0)$/i.test(args[0] ?? "on"); vs.forEach((v) => (on ? (v.locked = true) : delete v.locked)); return { ok: true, msg: `${vs.length} viewport${vs.length > 1 ? "s" : ""} ${on ? "locked" : "unlocked"}` }; }
        if (vs.some((v) => v.locked)) { dwg.undo(); throw new Error(`${cmd}: viewport is locked (vplock off)`); }
        if (cmd === "vpcenter") { const p = parsePoint(args[0] ?? "", P(0, 0)); if (!p) throw new Error("vpcenter: give a model point x,y"); vs.forEach((v) => (v.view = p)); return { ok: true, msg: `Viewport centred on ${fmt(p.x)},${fmt(p.y)}` }; }
        const k = parseScale(args[0] ?? "", dwg.units); if (!k) throw new Error("vpscale: give a scale like 1:50");
        vs.forEach((v) => (v.k = k / (L.pu ?? 1)));
        if (dwg.entities.some((e) => e.layer === "TITLE")) titleBlock(dwg, L, titleFields(dwg));
        return { ok: true, msg: `Viewport scale ${scaleLabel(k, dwg.units)}` };
      }
      case "titleblock": case "tb": {
        const L = dwg.layout(); if (!L) throw new Error("titleblock: switch to a layout first");
        dwg.checkpoint(); const f = { ...titleFields(dwg), ...(args[0] ? { project: args[0] } : {}), ...(args[1] ? { title: args[1] } : {}), ...(args[2] ? { number: args[2] } : {}), ...(args[3] ? { drawnBy: args[3] } : {}) };
        titleBlock(dwg, L, f); return { ok: true, msg: `Title block on ${L.name}` };
      }
      case "units": { if (!["mm", "cm", "m", "in", "ft"].includes(args[0])) throw new Error("units: mm|cm|m|in|ft"); dwg.units = args[0]; return { ok: true, msg: `Units: ${dwg.units}` }; }
      case "zoom": case "z": case "ze": ctx.zoomExtents?.(); return { ok: true, msg: "Zoomed to extents" };
      case "undo": case "u": return { ok: dwg.undo(), msg: "Undo" };
      case "redo": return { ok: dwg.redo(), msg: "Redo" };
      case "info": { const b = bbox(dwg.entities); return { ok: true, msg: `${dwg.entities.length} objects, ${dwg.layers.length} layers, ${Object.values(dwg.blocks).filter((b) => !b.anon).length} blocks, units ${dwg.units}` + (b ? `, extents ${fmt(b.x0)},${fmt(b.y0)} → ${fmt(b.x1)},${fmt(b.y1)}` : "") }; }
      default: throw new Error(`Unknown command "${cmd}". Type help.`);
    }
  } catch (err) {
    return { ok: false, msg: (err as Error).message };
  }
  return { ok: true, msg: added.length ? `${cmd}: +${added.length}` : cmd, added };
}

const fmt = (n: number) => (Math.round(n * 100) / 100).toString();

/** Run a whole script (newline separated or an array). Stops nothing on error: reports each. */
export function runScript(ctx: CmdContext, script: string | string[]) {
  const lines = Array.isArray(script) ? script : script.split(/\r?\n|;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const results = lines.map((l) => ({ line: l.trim(), ...runLine(ctx, l) })).filter((r) => r.line);
  return { ok: results.every((r) => r.ok), results, added: results.flatMap((r) => r.added ?? []) };
}

/** Load a linetype by name (standard ones on first use) and return its proper name. */
export function useLinetype(dwg: Drawing, name: string): string {
  const have = dwg.linetype(name); if (have) return have.name;
  const std = standardLinetype(name, dwg.units); if (!std) throw new Error(`linetype: unknown ${name}. Standard: ${STANDARD_LINETYPES.join(" ")}`);
  dwg.linetypes.push(std); return std.name;
}
/** Lineweight argument: mm, -3 for "default", null for ByLayer. */
function lwArg(s: string): number | null {
  if (/^bylayer$/i.test(s)) return null; if (/^default$/i.test(s)) return -3;
  const v = parseFloat(s); if (!(v >= 0) || v > 2.11) throw new Error(`lineweight: 0 to 2.11 mm, default or bylayer`); return nearestLw(v);
}
export const lwName = (v?: number) => (v === undefined ? "ByLayer" : v < 0 ? "Default" : `${v} mm`);
/** Keep what the current title block says when it is redrawn. */
function titleFields(dwg: Drawing) {
  const t = dwg.entities.filter((e) => e.layer === "TITLE" && e.type === "text") as Extract<Entity, { type: "text" }>[];
  const after = (label: string) => { const i = t.findIndex((e) => e.text === label); if (i < 0) return undefined; const lab = t[i]; return t.filter((e) => e !== lab && Math.abs(e.p.x - lab.p.x) < 1e-6 && e.p.y < lab.p.y).sort((a, b) => b.p.y - a.p.y)[0]?.text; };
  const f: Record<string, string | undefined> = { project: after("PROJECT"), title: after("DRAWING TITLE"), number: after("SHEET NO.") };
  for (const k of Object.keys(f)) if (f[k] === undefined) delete f[k];
  return f;
}
