// AutoLISP drawing functions for Linea: command, entmake/entget/entmod, ssget,
// getpoint and friends, getvar/setvar, tblsearch. Maps AutoLISP's DXF-style
// entity lists onto Linea's model, and AutoCAD-style (command ...) calls onto
// Linea commands, so most everyday AutoLISP routines run unchanged.
import { Drawing, Entity, NewEntity, Pt, P, bbox, transform, norm360, dist, deg, rad, polar, arc3, hitDist, snapPoints, insideLoops, dimGeom } from "./model";
import { runLine, CmdContext } from "./commands";
import { normPattern } from "./hatch";
import { explode } from "./edit";
import { Lisp, LispError, Val, Gen, Cons, Sym, Int, Ename, PickSet, Lambda, Builtin, list, toArray, num, str, show, isNum, ptOf, wcmatch, truthy } from "./lisp";

/** What the program can ask the person for. */
export type InputKind = "point" | "corner" | "text" | "entity" | "select";
export interface InputRequest { kind: InputKind; prompt: string; base?: Pt | null; keywords?: string[]; single?: boolean }
/** null = the person pressed Enter with nothing. The host rejects the promise on Esc. */
export type InputAnswer = { pt?: Pt; text?: string; id?: number; ids?: number[] } | null;

export interface LispHost {
  print(text: string): void;
  warn(text: string): void;
  input(req: InputRequest): Promise<InputAnswer>;
  alert?(text: string): void;
  changed?(): void;
  zoomExtents?(): void;
  fileName?(): string;
}

const DXF_TYPES: Record<string, string> = { line: "LINE", circle: "CIRCLE", arc: "ARC", poly: "LWPOLYLINE", text: "TEXT", dim: "DIMENSION", point: "POINT", hatch: "HATCH", mesh: "MESH" };
const WAIT = -1;
const UNITS_CODE: Record<string, number> = { in: 1, ft: 2, mm: 4, cm: 5, m: 6 };

export class LineaLisp {
  L = new Lisp();
  private pending: Val[] = [];
  private deleted = new Map<number, Entity>();
  private prevSel: number[] = [];
  private initBits = 0; private initKw: string[] = [];
  private vars = new Map<string, Val>();
  private tblIter = new Map<string, number>();
  busy = false;

  constructor(public ctx: CmdContext, public host: LispHost) {
    this.L.io = { out: (t) => host.print(t) };
    this.L.set("LUNITS", new Int(2)); this.L.set("LUPREC", new Int(4));
    for (const [k, v] of Object.entries({ CMDECHO: 1, OSMODE: 0, BLIPMODE: 0, ORTHOMODE: 0, AUNITS: 0, AUPREC: 4, LUNITS: 2, LUPREC: 4, PICKFIRST: 1, ERRNO: 0, MEASUREMENT: 1, ATTREQ: 1, ATTDIA: 0, FILEDIA: 0, EXPERT: 0, HIGHLIGHT: 1, CLAYOUT: 0 })) this.vars.set(k, new Int(v));
    for (const [k, v] of Object.entries({ TEXTSIZE: 2.5, FILLETRAD: 0, OFFSETDIST: 1, HPSCALE: 1, HPANG: 0, DIMSCALE: 1, DIMTXT: 2.5, LTSCALE: 1, ANGBASE: 0, THICKNESS: 0, ELEVATION: 0 })) this.vars.set(k, v);
    this.vars.set("HPNAME", "ANSI31"); this.vars.set("CECOLOR", "BYLAYER"); this.vars.set("CELTYPE", "BYLAYER"); this.vars.set("TEXTSTYLE", "Standard");
    this.install();
  }

  get dwg(): Drawing { return this.ctx.dwg; }

  // ------------------------------------------------------------ running
  /** Evaluate source typed at the command line or in the console. Returns the printed result. */
  async evaluate(src: string): Promise<{ ok: boolean; value: string }> {
    return this.guard(async () => { const v = await this.L.run(src); return v; });
  }
  /** Load a .lsp file (APPLOAD): keep it in the in-memory file store and run it. */
  async load(name: string, text: string): Promise<{ ok: boolean; value: string; commands: string[] }> {
    const key = name.replace(/\\/g, "/").split("/").pop()!.toLowerCase();
    this.L.files.set(key, text);
    const before = new Set(this.commandNames());
    const r = await this.guard(() => this.L.run(text));
    const commands = this.commandNames().filter((c) => !before.has(c));
    const st = this.L.intern("S::STARTUP").value; if (r.ok && st instanceof Lambda) await this.guard(() => this.L.call(st, []));
    return { ...r, commands };
  }
  /** Names of C: commands defined so far (without the C: prefix, lower case). */
  commandNames(): string[] { return [...this.L.syms.values()].filter((s) => s.name.startsWith("C:") && s.value instanceof Lambda).map((s) => s.name.slice(2).toLowerCase()); }
  hasCommand(name: string) { const s = this.L.syms.get("C:" + name.toUpperCase()); return !!s && s.value instanceof Lambda; }
  async runCommand(name: string) { return this.guard(() => this.L.call(this.L.intern("C:" + name.toUpperCase()).value, [])); }
  cancel() { if (this.busy) this.L.cancelled = true; }

  private async guard(fn: () => Promise<Val>): Promise<{ ok: boolean; value: string }> {
    if (this.busy) return { ok: false, value: "LISP is already running (press Esc to cancel it)" };
    this.busy = true; this.L.resetCounters(); const grouped = this.dwg.beginGroup();
    try {
      const v = await fn(); this.flush(true);
      return { ok: true, value: v instanceof Sym && v.name === "" ? "" : show(v) };
    } catch (e) {
      this.pending = [];
      const msg = e instanceof LispError ? e.message : e instanceof RangeError ? "stack overflow (recursion too deep)" : `internal error: ${(e as Error)?.message ?? e}`;
      const quiet = e instanceof LispError && e.quiet;
      const handler = this.L.intern("*ERROR*").value;
      if (handler instanceof Lambda && !(quiet && msg.startsWith("quit"))) {
        this.L.resetCounters();
        try { await this.L.call(handler, [quiet && /cancel/i.test(msg) ? "Function cancelled" : msg]); this.flush(true); }
        catch (e2) { this.pending = []; if (!(e2 instanceof LispError && e2.quiet)) this.host.warn(`; error in *error*: ${(e2 as Error).message}`); }
        return { ok: false, value: "" };
      }
      if (quiet) { if (/cancel/i.test(msg)) this.host.warn("*Cancel*"); return { ok: false, value: "" }; }
      this.host.warn(`; error: ${msg}`); return { ok: false, value: "" };
    } finally {
      if (grouped) this.dwg.endGroup();
      this.busy = false; this.host.changed?.();
    }
  }

  // ------------------------------------------------------------ entities <-> DXF lists
  private ename(id: number) { return new Ename(id); }
  private ent(v: Val, fn: string): Entity {
    const id = v instanceof Ename ? v.id : v instanceof Cons && v.car instanceof Ename ? v.car.id : NaN;
    const e = this.dwg.get(id); if (!e) throw new LispError(`bad argument type: lentityp ${show(v)} (${fn})`); return e;
  }
  private dp(code: number, v: Val): Val { return new Cons(new Int(code), v); }
  private p3(p: Pt, z = 0): Val { return list(p.x, p.y, z); }

  entget(e: Entity): Val {
    const out: Val[] = [this.dp(-1, this.ename(e.id)), this.dp(0, DXF_TYPES[e.type]), this.dp(5, e.id.toString(16).toUpperCase()), this.dp(8, e.layer)];
    if (e.color !== undefined) out.push(this.dp(62, new Int(e.color)));
    const g = (code: number, v: Val) => out.push(this.dp(code, v));
    const gp = (code: number, p: Pt) => out.push(new Cons(new Int(code), list(p.x, p.y, 0)));
    switch (e.type) {
      case "line": gp(10, e.a); gp(11, e.b); break;
      case "circle": gp(10, e.c); g(40, e.r); break;
      case "arc": gp(10, e.c); g(40, e.r); g(50, rad(e.start)); g(51, rad(e.end)); break;
      case "poly": g(90, new Int(e.pts.length)); g(70, new Int(e.closed ? 1 : 0)); g(43, 0); for (const p of e.pts) out.push(new Cons(new Int(10), list(p.x, p.y))); break;
      case "text": gp(10, e.p); g(40, e.h); g(1, e.text); g(50, rad(e.rot)); g(7, "Standard"); g(72, new Int(0)); gp(11, e.p); break;
      case "dim": { const d = dimGeom(e); gp(10, d.d2); gp(11, d.textPos); g(70, new Int(1)); g(1, ""); gp(13, e.a); gp(14, e.b); g(42, d.len); g(140, e.h); break; }
      case "point": gp(10, e.p); break;
      case "hatch": g(2, e.pattern); g(70, new Int(e.pattern === "SOLID" ? 1 : 0)); g(41, e.scale); g(52, rad(e.angle)); g(91, new Int(e.loops.length));
        for (const l of e.loops) { g(92, new Int(2)); g(93, new Int(l.length)); for (const p of l) out.push(new Cons(new Int(10), list(p.x, p.y))); } break;
      case "mesh": g(91, new Int(e.v.length)); for (const v of e.v) out.push(new Cons(new Int(10), list(v[0], v[1], v[2]))); break;
    }
    return list(...out);
  }

  /** DXF-style list -> new entity fields (no id). Unknown types return null. */
  private fromDxf(lst: Val, base?: Entity): NewEntity | null {
    const items = toArray(lst).filter((x): x is Cons => x instanceof Cons);
    const get = (code: number): Val | undefined => { const c = items.find((x) => x.car instanceof Int && x.car.v === code); return c ? c.cdr : undefined; };
    const all = (code: number) => items.filter((x) => x.car instanceof Int && x.car.v === code).map((x) => x.cdr);
    const p = (code: number, dflt?: Pt): Pt => { const v = get(code); if (v === undefined) { if (dflt) return dflt; throw new LispError(`entmake: missing group ${code}`); } const q = ptOf(v); return P(q[0], q[1]); };
    const n = (code: number, dflt?: number): number => { const v = get(code); if (v === undefined || !isNum(v)) { if (dflt !== undefined) return dflt; throw new LispError(`entmake: missing group ${code}`); } return num(v); };
    const type = String(get(0) ?? (base ? DXF_TYPES[base.type] : "")).toUpperCase();
    const layerV = get(8); const colorV = get(62);
    const common: { layer?: string; color?: number } = {};
    if (typeof layerV === "string") common.layer = layerV; else if (base) common.layer = base.layer;
    if (colorV !== undefined && isNum(colorV)) { const c = num(colorV); if (c > 0 && c < 256) common.color = c; } else if (base?.color !== undefined) common.color = base.color;
    const b = base as any;
    switch (type) {
      case "LINE": return { type: "line", a: p(10, b?.a), b: p(11, b?.b), ...common };
      case "CIRCLE": return { type: "circle", c: p(10, b?.c), r: n(40, b?.r), ...common };
      case "ARC": return { type: "arc", c: p(10, b?.c), r: n(40, b?.r), start: norm360(deg(n(50, b ? rad(b.start) : undefined))), end: norm360(deg(n(51, b ? rad(b.end) : undefined))), ...common };
      case "LWPOLYLINE": case "POLYLINE": {
        const pts = all(10).map((v) => { const q = ptOf(v); return P(q[0], q[1]); });
        const fl = get(70); const closed = fl !== undefined ? (num(fl) & 1) === 1 : !!b?.closed;
        if (pts.length < 2 && !b) throw new LispError("entmake: a polyline needs 2+ (10 x y) points");
        return { type: "poly", pts: pts.length ? pts : b.pts, closed, ...common };
      }
      case "TEXT": case "MTEXT": {
        const t = get(1); const v = get(11); const just = get(72); const useAlign = v !== undefined && just !== undefined && isNum(just) && num(just) !== 0;
        return { type: "text", p: useAlign ? p(11) : p(10, b?.p), h: n(40, b?.h ?? num(this.vars.get("TEXTSIZE") ?? 2.5)), text: typeof t === "string" ? t.replace(/\\P/g, " ") : b?.text ?? "", rot: deg(n(50, b ? rad(b.rot) : 0)), ...common };
      }
      case "POINT": return { type: "point", p: p(10, b?.p), ...common };
      case "DIMENSION": {
        const a = p(13, b?.a), bb = p(14, b?.b); const at = get(10);
        let off = b?.off ?? dist(a, bb) * 0.12 + 5;
        if (at !== undefined) { const q = ptOf(at); const L = dist(a, bb) || 1; off = (-(bb.y - a.y) * (q[0] - a.x) + (bb.x - a.x) * (q[1] - a.y)) / L; }
        return { type: "dim", a, b: bb, off, h: n(140, b?.h ?? Math.max(2.5, dist(a, bb) / 40)), ...common };
      }
      case "HATCH": {
        const pts = all(10).map((v) => { const q = ptOf(v); return P(q[0], q[1]); });
        // Split rings by the (93 . count) groups when present.
        const counts = all(93).map((v) => num(v)); const loops: Pt[][] = [];
        if (counts.length) { let i = 0; for (const c of counts) { loops.push(pts.slice(i, i + c)); i += c; } } else if (pts.length) loops.push(pts);
        if (!loops.length && !b) throw new LispError("entmake: a hatch needs boundary (10 x y) points");
        const pat = get(2);
        return { type: "hatch", loops: loops.length ? loops : b.loops, pattern: normPattern(typeof pat === "string" ? pat : b?.pattern ?? "ANSI31"), scale: n(41, b?.scale ?? 1), angle: deg(n(52, b ? rad(b.angle) : 0)), ...common };
      }
      default: return null;
    }
  }

  // ------------------------------------------------------------ selection sets
  private matchFilter(e: Entity, filter: Val): boolean {
    const items = toArray(filter); let i = 0;
    const evalSeq = (stop: string | null): boolean[] => {
      const res: boolean[] = [];
      while (i < items.length) {
        const it = items[i] as Cons; const code = it.car instanceof Int ? it.car.v : NaN;
        if (code === -4) {
          const op = String(it.cdr).toUpperCase(); i++;
          if (op.startsWith("<") && op.length > 2) { const inner = evalSeq(op.slice(1) + ">"); res.push(op === "<OR" ? inner.some(Boolean) : op === "<AND" ? inner.every(Boolean) : op === "<NOT" ? !inner[0] : op === "<XOR" ? inner.filter(Boolean).length === 1 : inner.every(Boolean)); continue; }
          if (stop && op === stop) return res;
          if (op.endsWith(">")) return res;
          // relational operator applies to the next group
          const nx = items[i++] as Cons; res.push(this.groupTest(e, nx, op)); continue;
        }
        res.push(this.groupTest(e, it, "=")); i++;
      }
      return res;
    };
    return evalSeq(null).every(Boolean);
  }
  private groupTest(e: Entity, g: Cons, op: string): boolean {
    const code = (g.car as Int).v; const want = g.cdr; const dl = toArray(this.entget(e)) as Cons[];
    if (code === 0) return wcmatch(DXF_TYPES[e.type], String(want).toUpperCase()) || (e.type === "poly" && wcmatch("POLYLINE", String(want).toUpperCase()));
    if (code === 8) return wcmatch(e.layer.toUpperCase(), String(want).toUpperCase());
    if (code === 62) { const c = e.color ?? 256; return cmpNum(c, num(want), op); }
    const have = dl.find((x) => x.car instanceof Int && x.car.v === code)?.cdr;
    if (have === undefined) return false;
    if (typeof have === "string") return wcmatch(have.toUpperCase(), String(want).toUpperCase());
    if (isNum(have)) return cmpNum(num(have), num(want), op);
    return show(have) === show(want);
  }
  private ss(ids: number[]): Val { if (!ids.length) return null; this.prevSel = ids; return new PickSet([...new Set(ids)]); }
  private visible(e: Entity) { const l = this.dwg.layers.find((x) => x.name === e.layer); return !l || l.visible; }
  private inWindow(e: Entity, a: Pt, b: Pt, crossing: boolean) {
    const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y); const bb = bbox([e]); if (!bb) return false;
    const inside = bb.x0 >= x0 && bb.x1 <= x1 && bb.y0 >= y0 && bb.y1 <= y1; const touches = bb.x1 >= x0 && bb.x0 <= x1 && bb.y1 >= y0 && bb.y0 <= y1;
    return inside || (crossing && touches);
  }
  private tol() { if (this.ctx.pickTol) return this.ctx.pickTol; const b = bbox(this.dwg.entities); return b ? Math.max(Math.hypot(b.x1 - b.x0, b.y1 - b.y0) / 200, 1e-6) : 1; }
  private nearest(p: Pt, tol = this.tol()): Entity | null {
    let best: Entity | null = null, bd = tol;
    for (const e of this.dwg.entities) { if (!this.visible(e)) continue; const d = hitDist(e, p); if (d <= bd) { bd = d; best = e; } }
    return best;
  }
  /** Ids named by a selection argument: a PickSet, an ename, an (ename pt) list. */
  private idsOf(v: Val): number[] {
    if (v instanceof PickSet) return v.ids.filter((id) => this.dwg.get(id));
    if (v instanceof Ename) return this.dwg.get(v.id) ? [v.id] : [];
    if (v instanceof Cons && v.car instanceof Ename) return this.idsOf(v.car);
    return [];
  }

  // ------------------------------------------------------------ asking the person
  private takeInit() { const r = { bits: this.initBits, kw: this.initKw }; this.initBits = 0; this.initKw = []; return r; }
  private matchKw(text: string, kws: string[]): string | null {
    const t = text.trim().replace(/^_/, "").toUpperCase(); if (!t) return null;
    for (const k of kws) { const req = (k.match(/^[A-Z0-9]+/)?.[0] ?? k.slice(0, 1)).length; if (k.toUpperCase().startsWith(t) && t.length >= Math.min(req, k.length)) return k; }
    return null;
  }
  private *ask(req: InputRequest): Gen {
    this.flush(false); this.host.changed?.();
    const ans = (yield this.host.input(req)) as InputAnswer;
    return ans as unknown as Val;
  }
  /** Split AutoLISP's optional (pt msg) / (msg pt) arguments. */
  private ptMsg(a: Val[]): { base: Pt | null; msg: string } {
    let base: Pt | null = null, msg = "";
    for (const x of a) { if (typeof x === "string") msg = x; else if (x instanceof Cons) { const q = ptOf(x); base = P(q[0], q[1]); } }
    return { base, msg };
  }
  private *getNumber(a: Val[], kind: "int" | "real" | "dist" | "angle"): Gen {
    const { bits, kw } = this.takeInit(); const { base, msg } = this.ptMsg(a);
    for (let tries = 0; tries < 50; tries++) {
      const usePts = kind === "dist" || kind === "angle";
      const ans = (yield* this.ask({ kind: usePts ? "point" : "text", prompt: msg, base, keywords: kw })) as unknown as InputAnswer;
      if (ans === null || (ans.text !== undefined && ans.text.trim() === "")) { if (bits & 1) { this.host.warn("Requires a value."); continue; } return null; }
      let v: number | null = null;
      if (ans.pt) {
        if (kind === "dist" || kind === "angle") {
          let from = base; let to = ans.pt;
          if (!from) { from = ans.pt; const second = (yield* this.ask({ kind: "point", prompt: "Second point: ", base: from })) as unknown as InputAnswer; if (!second?.pt) return null; to = second.pt; }
          v = kind === "dist" ? dist(from, to) : Math.atan2(to.y - from.y, to.x - from.x);
          if (kind === "angle" && v < 0) v += 2 * Math.PI;
        }
      } else if (ans.text !== undefined) {
        const k = this.matchKw(ans.text, kw); if (k) return k;
        const t = ans.text.trim();
        if (kind === "int") { if (/^[+-]?\d+$/.test(t)) v = parseInt(t, 10); else { this.host.warn("Requires an integer value."); continue; } }
        else if (kind === "angle") { const x = parseFloat(t); if (isNaN(x)) { this.host.warn("Requires a valid angle."); continue; } v = rad(x); }
        else { const x = Number(t); if (isNaN(x)) { this.host.warn("Requires numeric value."); continue; } v = x; }
      }
      if (v === null) continue;
      if ((bits & 2) && v === 0) { this.host.warn("Value must not be zero."); continue; }
      if ((bits & 4) && v < 0) { this.host.warn("Value must be positive."); continue; }
      return kind === "int" ? new Int(v) : v;
    }
    return null;
  }
  private *getPointLike(a: Val[], corner: boolean): Gen {
    const { bits, kw } = this.takeInit(); const { base, msg } = this.ptMsg(a);
    for (let tries = 0; tries < 50; tries++) {
      const ans = (yield* this.ask({ kind: corner ? "corner" : "point", prompt: msg, base, keywords: kw })) as unknown as InputAnswer;
      if (ans === null) { if (bits & 1) { this.host.warn("Point or option keyword required."); continue; } return null; }
      if (ans.pt) { this.ctx.last = ans.pt; return list(ans.pt.x, ans.pt.y, 0); }
      if (ans.text !== undefined) { const k = this.matchKw(ans.text, kw); if (k) return k; if (!ans.text.trim()) { if (bits & 1) continue; return null; } this.host.warn("Invalid point."); }
    }
    return null;
  }

  // ------------------------------------------------------------ (command ...)
  private *commandCall(a: Val[], final: boolean): Gen {
    if (!a.length) { this.pending = []; return null; }
    for (const x of a) {
      if (x === null) continue;
      if (x === "\\") { // PAUSE: let the person answer this prompt
        const ans = (yield* this.ask({ kind: "point", prompt: "", base: this.ctx.last })) as unknown as InputAnswer;
        if (ans?.pt) this.pending.push(list(ans.pt.x, ans.pt.y, 0)); else if (ans?.text !== undefined) this.pending.push(ans.text); else this.pending.push("");
        continue;
      }
      if (typeof x === "string" && /^_?non(e)?$|^_?(end|mid|cen|int|qua|nod|nea|per|tan|ins|app|ext)p?$/i.test(x.trim()) && this.pending.length) continue; // object snap overrides
      this.pending.push(x);
    }
    this.flush(final);
    return null;
  }

  /** Run every complete command in the queue. final: the program is done, so run what is there. */
  flush(final: boolean) {
    for (let guard = 0; this.pending.length && guard < 10000; guard++) {
      const q = this.pending; const name = q[0];
      if (typeof name !== "string") { this.host.warn(`; command: expected a command name, got ${show(name)}`); q.shift(); continue; }
      if (name === "") { q.shift(); continue; }
      const used = this.runCmd(name.replace(/^[_.\-+]+/, "").toUpperCase(), q.slice(1), final);
      if (used === WAIT) return; // waits for more input
      q.splice(0, used + 1);
    }
  }

  /** Returns how many argument tokens the command used, or 0 when it needs more. */
  /** Returns how many argument tokens the command used, or WAIT when it needs more. */
  private runCmd(cmd: string, t: Val[], final: boolean): number {
    const ctx = this.ctx, dwg = this.dwg;
    const isPt = (v: Val) => v instanceof Cons && isNum(v.car) && v.cdr instanceof Cons && isNum(v.cdr.car);
    const toPt = (v: Val): Pt => { if (typeof v === "string") { const m = v.split(",").map(Number); if (m.length >= 2 && !m.some(isNaN)) return P(m[0], m[1]); throw new LispError(`${cmd}: bad point "${v}"`); } const q = ptOf(v); return P(q[0], q[1]); };
    const ptish = (v: Val) => isPt(v) || (typeof v === "string" && /^-?[\d.]+,-?[\d.]+/.test(v));
    const numOf = (v: Val): number => (isNum(v) ? num(v) : typeof v === "string" && v.trim() !== "" && !isNaN(Number(v)) ? Number(v) : NaN);
    const endAt = () => t.findIndex((x) => x === "");
    const kw = (v: Val, ...ks: string[]) => typeof v === "string" && ks.includes(v.replace(/^_/, "").toUpperCase());
    const run = (line: string) => { const r = runLine(ctx, line); if (!r.ok) this.host.warn(`; ${cmd.toLowerCase()}: ${r.msg}`); return r; };
    const fmt = (p: Pt) => `${p.x},${p.y}`;
    /** Collect a selection: sets, enames, "L", "ALL", "P" ... up to "". Returns [ids, tokensUsed] or null when unfinished. */
    const selection = (from: number): [number[], number] | null => {
      const ids: number[] = []; let i = from;
      for (; i < t.length; i++) {
        const v = t[i]; if (v === "") return [ids, i - from + 1];
        if (v instanceof PickSet || v instanceof Ename || (v instanceof Cons && v.car instanceof Ename)) ids.push(...this.idsOf(v));
        else if (kw(v, "L", "LAST")) { const e = this.lastEnt(); if (e) ids.push(e.id); }
        else if (kw(v, "ALL")) ids.push(...dwg.entities.filter((e) => this.visible(e)).map((e) => e.id));
        else if (kw(v, "P", "PREVIOUS")) ids.push(...this.prevSel);
        else if (isPt(v)) { const e = this.nearest(toPt(v)); if (e) ids.push(e.id); }
      }
      return final ? [ids, i - from] : null;
    };
    const withSel = (ids: number[], fn: () => void) => { ctx.selection.clear(); ids.forEach((i) => ctx.selection.add(i)); fn(); this.prevSel = [...ids]; };
    const inPlace = (ids: number[], f: (p: Pt) => Pt, rot = 0, k = 1, mirrorAng: number | null = null) => {
      dwg.checkpoint();
      dwg.entities = dwg.entities.map((e) => {
        if (!ids.includes(e.id)) return e; const m = transform(e, f, rot, k);
        if (mirrorAng !== null && m.type === "arc" && e.type === "arc") { m.start = norm360(2 * mirrorAng - e.end); m.end = norm360(2 * mirrorAng - e.start); }
        return m;
      });
    };

    switch (cmd) {
      case "LINE": case "L": {
        const e = endAt(); const stop = t.findIndex((x) => kw(x, "C", "CLOSE"));
        const end = e < 0 ? stop : stop < 0 ? e : Math.min(e, stop); if (end < 0 && !final) return WAIT;
        const seg = t.slice(0, end < 0 ? t.length : end).filter((x) => !kw(x, "U", "UNDO")).map(toPt);
        if (end >= 0 && t[end] !== "" && seg.length) seg.push(seg[0]);
        if (seg.length >= 2) run(`line ${seg.map(fmt).join(" ")}`);
        if (seg.length) ctx.last = seg[seg.length - 1];
        return end < 0 ? t.length : end + 1;
      }
      case "PLINE": case "PL": case "LWPOLYLINE": {
        const pts: Pt[] = []; let closed = false; let i = 0;
        for (; i < t.length; i++) {
          const v = t[i]; if (v === "") break;
          if (kw(v, "C", "CLOSE", "CL")) { closed = true; break; }
          if (kw(v, "W", "WIDTH", "H", "HALFWIDTH")) { i += 2; continue; }
          if (kw(v, "L", "LINE", "U", "UNDO")) continue;
          if (kw(v, "A", "ARC")) { this.host.warn("; pline: arc segments are not supported yet, drawing straight segments"); continue; }
          pts.push(toPt(v));
        }
        if (i >= t.length && !final) return WAIT;
        if (pts.length >= 2) { run(`pline ${pts.map(fmt).join(" ")}${closed ? " close" : ""}`); ctx.last = pts[pts.length - 1]; }
        return Math.min(i + 1, t.length);
      }
      case "CIRCLE": case "C": {
        if (kw(t[0], "2P")) { if (t.length < 3) return final ? t.length : WAIT; const a = toPt(t[1]), b = toPt(t[2]); run(`circle ${fmt(P((a.x + b.x) / 2, (a.y + b.y) / 2))} ${dist(a, b) / 2}`); return 3; }
        if (kw(t[0], "3P")) { if (t.length < 4) return final ? t.length : WAIT; const a = arc3(toPt(t[1]), toPt(t[2]), toPt(t[3])); if (a) run(`circle ${fmt(a.c)} ${a.r}`); return 4; }
        if (t.length < 2) return final ? t.length : WAIT;
        const c = toPt(t[0]);
        if (kw(t[1], "D", "DIAMETER")) { if (t.length < 3) return final ? t.length : WAIT; run(`circle ${fmt(c)} ${numOf(t[2]) / 2}`); return 3; }
        const r = ptish(t[1]) ? dist(c, toPt(t[1])) : numOf(t[1]); run(`circle ${fmt(c)} ${r}`); return 2;
      }
      case "ARC": case "A": {
        if (kw(t[0], "C", "CE", "CENTER")) { if (t.length < 4) return final ? t.length : WAIT; const c = toPt(t[1]), s = toPt(t[2]), e = toPt(t[3]);
          run(`arc ${fmt(c)} ${dist(c, s)} ${norm360(deg(Math.atan2(s.y - c.y, s.x - c.x)))} ${norm360(deg(Math.atan2(e.y - c.y, e.x - c.x)))}`); return 4; }
        if (kw(t[1], "C", "CE", "CENTER")) { if (t.length < 4) return final ? t.length : WAIT; const s = toPt(t[0]), c = toPt(t[2]), e = toPt(t[3]);
          run(`arc ${fmt(c)} ${dist(c, s)} ${norm360(deg(Math.atan2(s.y - c.y, s.x - c.x)))} ${norm360(deg(Math.atan2(e.y - c.y, e.x - c.x)))}`); return 4; }
        if (t.length < 3) return final ? t.length : WAIT; run(`arc3 ${fmt(toPt(t[0]))} ${fmt(toPt(t[1]))} ${fmt(toPt(t[2]))}`); return 3;
      }
      case "RECTANG": case "RECTANGLE": case "REC": {
        if (t.length < 2) return final ? t.length : WAIT; const a = toPt(t[0]);
        if (kw(t[1], "D", "DIMENSIONS")) { if (t.length < 4) return final ? t.length : WAIT; run(`rect ${fmt(a)} ${numOf(t[2])} ${numOf(t[3])}`); return t.length > 4 && ptish(t[4]) ? 5 : 4; }
        run(`rect ${fmt(a)} ${fmt(toPt(t[1]))}`); return 2;
      }
      case "TEXT": case "DTEXT": case "DT": {
        let i = 0; while (kw(t[i], "J", "JUSTIFY", "S", "STYLE")) i += 2;
        if (t.length < i + 4) return final ? t.length : WAIT;
        const p = toPt(t[i]); const h = numOf(t[i + 1]); const r = numOf(t[i + 2]); const s = typeof t[i + 3] === "string" ? (t[i + 3] as string) : show(t[i + 3], true);
        dwg.checkpoint(); const e = dwg.add({ type: "text", p, h: isNaN(h) ? num(this.vars.get("TEXTSIZE") ?? 2.5) : h, text: s, rot: isNaN(r) ? 0 : r }); void e;
        return i + 4 + (cmd === "DTEXT" || cmd === "DT" ? (t[i + 4] === "" ? 1 : 0) : 0);
      }
      case "MTEXT": case "MT": {
        const e = endAt(); if (e < 0 && !final) return WAIT; const end = e < 0 ? t.length : e;
        const p = toPt(t[0]); const words = t.slice(2, end).filter((x) => typeof x === "string" && !kw(x, "H", "J", "R", "S", "W")) as string[];
        if (words.length) { dwg.checkpoint(); dwg.add({ type: "text", p, h: num(this.vars.get("TEXTSIZE") ?? 2.5), text: words.join(" "), rot: 0 }); }
        return e < 0 ? t.length : e + 1;
      }
      case "POINT": case "PO": { if (!t.length) return WAIT; run(`point ${fmt(toPt(t[0]))}`); return 1; }
      case "POLYGON": case "POL": {
        if (t.length < 2) return final ? t.length : WAIT; const sides = numOf(t[0]);
        if (kw(t[1], "E", "EDGE")) { if (t.length < 4) return final ? t.length : WAIT; const a = toPt(t[2]), b = toPt(t[3]); const L = dist(a, b); const R = L / (2 * Math.sin(Math.PI / sides));
          const mid = P((a.x + b.x) / 2, (a.y + b.y) / 2); const ang = Math.atan2(b.y - a.y, b.x - a.x) + Math.PI / 2; const ap = R * Math.cos(Math.PI / sides); const c = P(mid.x + ap * Math.cos(ang), mid.y + ap * Math.sin(ang));
          run(`polygon ${fmt(c)} ${R} ${sides} ${deg(Math.atan2(a.y - c.y, a.x - c.x))}`); return 4; }
        const c = toPt(t[1]); let i = 2; let circ = false; if (kw(t[2], "I", "INSCRIBED")) i = 3; else if (kw(t[2], "C", "CIRCUMSCRIBED")) { circ = true; i = 3; }
        if (t.length <= i) return final ? t.length : WAIT;
        let R: number, r0 = 90; if (ptish(t[i])) { const q = toPt(t[i]); R = dist(c, q); r0 = deg(Math.atan2(q.y - c.y, q.x - c.x)); if (circ) r0 += 180 / sides; } else R = numOf(t[i]);
        if (circ) R = R / Math.cos(Math.PI / sides);
        run(`polygon ${fmt(c)} ${R} ${sides} ${circ && !ptish(t[i]) ? 90 + 180 / sides : r0}`); return i + 1;
      }
      case "LAYER": case "LA": {
        let i = 0;
        for (; i < t.length; i++) {
          const o = t[i]; if (o === "") break;
          const op = typeof o === "string" ? o.replace(/^_/, "").toUpperCase() : "";
          const arg = (k: number) => (t.length > i + k ? t[i + k] : undefined);
          const names = (v: Val | undefined) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
          const match = (v: Val | undefined) => { const ns = names(v); return dwg.layers.filter((l) => ns.some((n) => wcmatch(l.name.toUpperCase(), n.toUpperCase()))); };
          if (["M", "MAKE", "S", "SET"].includes(op)) { const n = arg(1); if (n === undefined) return final ? t.length : WAIT; if (n !== "") { if (op.startsWith("M") || dwg.layers.some((l) => l.name === n)) { dwg.layer(String(n)); dwg.current = String(n); } else this.host.warn(`; layer: no layer named ${n}`); } i += 1; }
          else if (["N", "NEW"].includes(op)) { const n = arg(1); if (n === undefined) return final ? t.length : WAIT; names(n).forEach((x) => dwg.layer(x)); i += 1; }
          else if (["C", "COLOR"].includes(op)) { const c = arg(1), w = arg(2); if (w === undefined) return final ? t.length : WAIT; const ci = Math.round(numOf(c ?? "")); const ls = w === "" ? [dwg.layer(dwg.current)] : match(w); if (!isNaN(ci)) ls.forEach((l) => (l.color = Math.max(1, Math.min(255, Math.abs(ci))))); i += w === "" ? 1 : 2; }
          else if (["ON", "OFF", "F", "FREEZE", "T", "THAW", "LO", "LOCK", "U", "UNLOCK"].includes(op)) { const w = arg(1); if (w === undefined) return final ? t.length : WAIT; for (const l of match(w)) { if (op === "ON" || op.startsWith("T")) l.visible = true; else if (op === "OFF" || op.startsWith("F")) l.visible = false; else if (op.startsWith("LO")) l.locked = true; else l.locked = false; } i += 1; }
          else if (["L", "LTYPE", "LW", "LWEIGHT", "TR", "TRANSPARENCY", "P", "PLOT", "MATERIAL", "MAT"].includes(op)) { i += 2; }
          else if (["?"].includes(op)) { this.host.print(dwg.layers.map((l) => l.name).join(", ") + "\n"); i += 1; }
          else if (op) { /* layer name answering a previous prompt: ignore */ }
        }
        if (i >= t.length && !final) return WAIT;
        return Math.min(i + 1, t.length);
      }
      case "ERASE": case "E": case "DELETE": { const s = selection(0); if (!s) return WAIT; if (s[0].length) withSel(s[0], () => run("delete")); return s[1]; }
      case "SELECT": { const s = selection(0); if (!s) return WAIT; ctx.selection.clear(); s[0].forEach((i) => ctx.selection.add(i)); this.prevSel = s[0]; return s[1]; }
      case "EXPLODE": case "X": { const s = selection(0); if (!s) return WAIT; if (s[0].length) { dwg.checkpoint(); explode(dwg, new Set(s[0])); } return s[1]; }
      case "MOVE": case "M": case "COPY": case "CO": case "CP": {
        const s = selection(0); if (!s) return WAIT; let i = s[1]; if (kw(t[i], "M", "MULTIPLE", "O", "MODE")) i++; if (kw(t[i], "S", "SINGLE")) i++;
        if (t.length < i + 1) return final ? t.length : WAIT;
        if (kw(t[i], "D", "DISPLACEMENT")) { if (t.length < i + 2) return final ? t.length : WAIT; const d = toPt(t[i + 1]); this.moveCopy(s[0], d, cmd.startsWith("C")); return i + 2; }
        const base = toPt(t[i]); const copy = cmd.startsWith("C");
        if (t.length < i + 2) { if (!final) return WAIT; this.moveCopy(s[0], base, copy); return t.length; }
        if (t[i + 1] === "") { this.moveCopy(s[0], base, copy); return i + 2; }
        if (!copy) { const to = toPt(t[i + 1]); this.moveCopy(s[0], P(to.x - base.x, to.y - base.y), false); return i + 2; }
        let k = i + 1; for (; k < t.length && t[k] !== "" && !kw(t[k], "E", "EXIT", "U", "UNDO", "A", "ARRAY"); k++) { const to = toPt(t[k]); this.moveCopy(s[0], P(to.x - base.x, to.y - base.y), true); }
        if (k >= t.length && !final) { /* copies already made; keep reading more destinations */ this.pending.splice(1 + i + 1, k - (i + 1)); return WAIT; }
        return Math.min(k + 1, t.length);
      }
      case "ROTATE": case "RO": {
        const s = selection(0); if (!s) return WAIT; const i = s[1]; if (t.length < i + 2) return final ? t.length : WAIT;
        const c = toPt(t[i]); let a: number; if (kw(t[i + 1], "R", "REFERENCE")) { this.host.warn("; rotate: Reference is not supported"); return t.length; }
        if (ptish(t[i + 1])) { const q = toPt(t[i + 1]); a = deg(Math.atan2(q.y - c.y, q.x - c.x)); } else a = numOf(t[i + 1]);
        const cs = Math.cos(rad(a)), sn = Math.sin(rad(a));
        inPlace(s[0], (p) => P(c.x + (p.x - c.x) * cs - (p.y - c.y) * sn, c.y + (p.x - c.x) * sn + (p.y - c.y) * cs), a); return i + 2;
      }
      case "SCALE": case "SC": {
        const s = selection(0); if (!s) return WAIT; const i = s[1]; if (t.length < i + 2) return final ? t.length : WAIT;
        const c = toPt(t[i]); const k = ptish(t[i + 1]) ? dist(c, toPt(t[i + 1])) : numOf(t[i + 1]);
        inPlace(s[0], (p) => P(c.x + (p.x - c.x) * k, c.y + (p.y - c.y) * k), 0, k); return i + 2;
      }
      case "MIRROR": case "MI": {
        const s = selection(0); if (!s) return WAIT; const i = s[1]; if (t.length < i + 2) return final ? t.length : WAIT;
        const a = toPt(t[i]), b = toPt(t[i + 1]); const erase = kw(t[i + 2], "Y", "YES"); const used = t.length > i + 2 && (kw(t[i + 2], "Y", "YES", "N", "NO") || t[i + 2] === "") ? i + 3 : i + 2;
        if (t.length < i + 3 && !final) return WAIT;
        const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy || 1; const f = (p: Pt) => { const tt = ((p.x - a.x) * dx + (p.y - a.y) * dy) / L; const fx = a.x + tt * dx, fy = a.y + tt * dy; return P(2 * fx - p.x, 2 * fy - p.y); };
        const ang = deg(Math.atan2(dy, dx));
        if (erase) inPlace(s[0], f, 0, 1, ang);
        else { dwg.checkpoint(); for (const id of s[0]) { const e = dwg.get(id)!; const m = transform(e, f); if (m.type === "arc" && e.type === "arc") { m.start = norm360(2 * ang - e.end); m.end = norm360(2 * ang - e.start); } const { id: _i, ...rest } = m; dwg.add(rest as NewEntity); } }
        return used;
      }
      case "OFFSET": case "O": {
        if (!t.length) return WAIT; let i = 0; let d = numOf(t[0]); if (kw(t[0], "T", "THROUGH")) d = NaN; if (!isNaN(d)) { this.vars.set("OFFSETDIST", d); i = 1; }
        for (; i + 1 < t.length && t[i] !== ""; i += 2) { const pick = this.pickPoint(t[i]); const side = toPt(t[i + 1]); run(`offset ${num(this.vars.get("OFFSETDIST") ?? 1)} ${fmt(pick)} ${fmt(side)}`); }
        if (i >= t.length && !final) return WAIT; return Math.min(i + 1, t.length);
      }
      case "FILLET": case "F": {
        let i = 0; if (kw(t[0], "R", "RADIUS")) { if (t.length < 2) return final ? t.length : WAIT; this.vars.set("FILLETRAD", numOf(t[1])); i = 2; }
        if (t.length < i + 2) { if (!final) return WAIT; return t.length; }
        run(`fillet ${num(this.vars.get("FILLETRAD") ?? 0)} ${fmt(this.pickPoint(t[i]))} ${fmt(this.pickPoint(t[i + 1]))}`); return i + 2;
      }
      case "TRIM": case "TR": case "EXTEND": case "EX": {
        const e1 = endAt(); if (e1 < 0) { if (!final) return WAIT; } const start = e1 < 0 ? 0 : e1 + 1;
        let k = start; for (; k < t.length && t[k] !== ""; k++) run(`${cmd.startsWith("T") ? "trim" : "extend"} ${fmt(this.pickPoint(t[k]))}`);
        if (k >= t.length && !final) { this.pending.splice(1 + start, k - start); return WAIT; }
        return Math.min(k + 1, t.length);
      }
      case "HATCH": case "BHATCH": case "H": case "BH": {
        let pat = String(this.vars.get("HPNAME") ?? "ANSI31"), scale = num(this.vars.get("HPSCALE") ?? 1), ang = num(this.vars.get("HPANG") ?? 0); const picks: Pt[] = []; let ids: number[] | null = null; let i = 0;
        for (; i < t.length; i++) {
          const v = t[i]; if (v === "") break;
          if (kw(v, "P", "PROPERTIES")) { pat = String(t[++i] ?? pat); if (isNum(t[i + 1] ?? null) || !isNaN(numOf(t[i + 1] ?? ""))) scale = numOf(t[++i]); if (isNum(t[i + 1] ?? null) || !isNaN(numOf(t[i + 1] ?? ""))) ang = numOf(t[++i]); continue; }
          if (kw(v, "S", "SELECT")) { const s = selection(i + 1); if (!s) return WAIT; ids = s[0]; i += s[1]; continue; }
          if (ptish(v)) picks.push(toPt(v));
        }
        if (i >= t.length && !final) return WAIT;
        const head = `hatch ${pat.toUpperCase()} ${scale} ${ang}`;
        if (ids) withSel(ids, () => run(`${head} sel`)); for (const p of picks) run(`${head} ${fmt(p)}`);
        return Math.min(i + 1, t.length);
      }
      case "DIMLINEAR": case "DIMALIGNED": case "DIMLIN": case "DIMALI": case "DAL": case "DLI": {
        if (t.length < 3) return final ? t.length : WAIT; const a = toPt(t[0]), b = toPt(t[1]), c = toPt(t[2]);
        const L = dist(a, b) || 1; const off = (-(b.y - a.y) * (c.x - a.x) + (b.x - a.x) * (c.y - a.y)) / L; run(`dim ${fmt(a)} ${fmt(b)} ${off}`); return 3;
      }
      case "ZOOM": case "Z": { if (t.length && ["E", "EXTENTS", "A", "ALL"].some((k) => kw(t[0], k))) { ctx.zoomExtents?.(); return 1; } if (kw(t[0], "W", "WINDOW")) return Math.min(3, t.length); if (kw(t[0], "P", "PREVIOUS", "C", "CENTER", "S", "SCALE", "O", "OBJECT")) { return Math.min(t[0] === "C" ? 3 : 1, t.length); } ctx.zoomExtents?.(); return t.length && t[0] === "" ? 1 : 0; }
      case "UNDO": case "U": {
        if (cmd === "U") { dwg.undo(); return 0; }
        if (!t.length) return final ? 0 : WAIT;
        if (kw(t[0], "A", "AUTO", "C", "CONTROL")) return Math.min(2, t.length);
        if (kw(t[0], "BE", "BEGIN", "E", "END", "M", "MARK", "G", "GROUP")) return 1;
        if (kw(t[0], "B", "BACK")) { dwg.undo(); return 1; }
        const n = numOf(t[0]); if (!isNaN(n)) for (let k = 0; k < n; k++) dwg.undo(); return 1;
      }
      case "REDRAW": case "REGEN": case "REGENALL": case "R": case "RE": this.host.changed?.(); return t[0] === "" ? 1 : 0;
      case "OSNAP": case "OS": case "ORTHO": case "SNAP": case "GRID": case "UCS": case "PLAN": case "VIEW": { const e = endAt(); if (e < 0 && !final) return WAIT; return e < 0 ? t.length : e + 1; }
      case "UNITS": case "UN": { if (!t.length) return final ? 0 : WAIT; run(`units ${String(t[0]).toLowerCase()}`); return 1; }
      default: {
        // Anything else: hand it to Linea's own command language (e.g. "rect", "dim", "plot").
        const e = endAt(); if (e < 0 && !final) return WAIT; const end = e < 0 ? t.length : e;
        const line = [cmd.toLowerCase(), ...t.slice(0, end).map((v) => (v instanceof PickSet || v instanceof Ename ? "" : ptish(v) ? fmt(toPt(v)) : typeof v === "string" ? (/\s/.test(v) ? `"${v}"` : v) : isNum(v) ? String(num(v)) : show(v, true)))].filter(Boolean).join(" ");
        const sels = t.slice(0, end).flatMap((v) => this.idsOf(v)); if (sels.length) { ctx.selection.clear(); sels.forEach((i) => ctx.selection.add(i)); }
        const r = runLine(ctx, line); if (!r.ok) this.host.warn(/^Unknown command/.test(r.msg) ? `Unknown command "${cmd}".` : `; ${cmd.toLowerCase()}: ${r.msg}`);
        return e < 0 ? t.length : e + 1;
      }
    }
  }
  private moveCopy(ids: number[], d: Pt, copy: boolean) {
    const f = (p: Pt) => P(p.x + d.x, p.y + d.y);
    this.dwg.checkpoint();
    if (copy) { for (const id of ids) { const e = this.dwg.get(id); if (!e) continue; const { id: _i, ...rest } = transform(e, f); this.dwg.add(rest as NewEntity); } }
    else this.dwg.entities = this.dwg.entities.map((e) => (ids.includes(e.id) ? transform(e, f) : e));
    this.prevSel = [...ids];
  }
  /** A pick point for an entity argument: (ename pt) uses pt, a bare ename uses a point on it. */
  private pickPoint(v: Val): Pt {
    if (v instanceof Cons && v.car instanceof Ename && v.cdr instanceof Cons) { const q = ptOf(v.cdr.car); return P(q[0], q[1]); }
    if (v instanceof Ename) { const e = this.dwg.get(v.id); if (!e) throw new LispError("entity was deleted"); return this.pointOn(e); }
    const q = ptOf(v); return P(q[0], q[1]);
  }
  private pointOn(e: Entity): Pt {
    switch (e.type) {
      case "line": return P((e.a.x + e.b.x) / 2, (e.a.y + e.b.y) / 2);
      case "circle": return polar(e.c, e.r, 45);
      case "arc": return polar(e.c, e.r, e.start + norm360(e.end - e.start) / 2);
      case "poly": return P((e.pts[0].x + e.pts[1].x) / 2, (e.pts[0].y + e.pts[1].y) / 2);
      default: return snapPoints(e)[0]?.p ?? P(0, 0);
    }
  }
  private lastEnt(): Entity | null { let best: Entity | null = null; for (const e of this.dwg.entities) if (!best || e.id > best.id) best = e; return best; }

  // ------------------------------------------------------------ builtins
  private install() {
    const L = this.L, self = this, T = L.T; const bool = (b: boolean): Val => (b ? T : null);
    const QUIET = L.intern("");
    // (princ) with no arguments returns a "quiet" value that prints nothing.
    const princ = L.get("PRINC") as Builtin; L.def("PRINC", (a, l) => (a.length ? princ.fn(a, l) as Val : QUIET));

    // ----- geometry
    L.def("POLAR", (a) => { const p = ptOf(a[0]); const an = num(a[1]), d = num(a[2]); const x = p[0] + d * Math.cos(an), y = p[1] + d * Math.sin(an); return toArray(a[0]).length > 2 ? list(x, y, p[2]) : list(x, y); });
    L.def("DISTANCE", (a) => { const p = ptOf(a[0]), q = ptOf(a[1]); const threeD = toArray(a[0]).length > 2 && toArray(a[1]).length > 2; return Math.hypot(q[0] - p[0], q[1] - p[1], threeD ? q[2] - p[2] : 0); });
    L.def("ANGLE", (a) => { const p = ptOf(a[0]), q = ptOf(a[1]); let r = Math.atan2(q[1] - p[1], q[0] - p[0]); if (r < 0) r += 2 * Math.PI; return r; });
    L.def("INTERS", (a) => {
      const [p1, p2, p3, p4] = a.slice(0, 4).map((x) => ptOf(x)); const onSeg = a.length < 5 || a[4] !== null;
      const d = (p2[0] - p1[0]) * (p4[1] - p3[1]) - (p2[1] - p1[1]) * (p4[0] - p3[0]); if (Math.abs(d) < 1e-12) return null;
      const s = ((p3[0] - p1[0]) * (p4[1] - p3[1]) - (p3[1] - p1[1]) * (p4[0] - p3[0])) / d, u = ((p3[0] - p1[0]) * (p2[1] - p1[1]) - (p3[1] - p1[1]) * (p2[0] - p1[0])) / d;
      if (onSeg && (s < -1e-10 || s > 1 + 1e-10 || u < -1e-10 || u > 1 + 1e-10)) return null;
      return list(p1[0] + s * (p2[0] - p1[0]), p1[1] + s * (p2[1] - p1[1]), 0);
    });
    L.def("TRANS", (a) => { const p = ptOf(a[0]); return toArray(a[0]).length > 2 ? list(p[0], p[1], p[2]) : list(p[0], p[1]); });
    L.def("OSNAP", (a) => {
      const q = ptOf(a[0]); const p = P(q[0], q[1]); const modes = str(a[1]).toLowerCase().replace(/_/g, "").split(",").map((s) => s.trim().slice(0, 3));
      const kinds: Record<string, string[]> = { end: ["end"], mid: ["mid"], cen: ["center"], nod: ["node"], qua: ["quad"], ins: ["ins"] };
      let best: Pt | null = null, bd = this.tol() * 3;
      for (const e of this.dwg.entities) for (const s of snapPoints(e)) if (modes.some((m) => kinds[m]?.includes(s.kind))) { const d = dist(s.p, p); if (d < bd) { bd = d; best = s.p; } }
      if (!best && modes.includes("nea")) { const e = this.nearest(p, this.tol() * 3); if (e) best = p; }
      return best ? list(best.x, best.y, 0) : null;
    });
    L.def("TEXTBOX", (a) => { const items = toArray(a[0]) as Cons[]; const g = (c: number) => items.find((x) => x instanceof Cons && x.car instanceof Int && x.car.v === c)?.cdr; const h = isNum(g(40) ?? null) ? num(g(40)!) : num(this.vars.get("TEXTSIZE") ?? 2.5); const s = String(g(1) ?? ""); return list(list(0, 0, 0), list(h * 0.6 * Math.max(1, s.length), h, 0)); });

    // ----- system variables
    L.def("GETVAR", (a) => this.getvar(str(a[0]).toUpperCase()));
    L.def("SETVAR", (a) => this.setvar(str(a[0]).toUpperCase(), a[1]));

    // ----- entities
    L.def("ENTLAST", () => { const e = this.lastEnt(); return e ? this.ename(e.id) : null; });
    L.def("ENTNEXT", (a) => { const ents = this.dwg.entities; if (!a.length || a[0] === null) return ents[0] ? this.ename(ents[0].id) : null; const i = ents.findIndex((e) => a[0] instanceof Ename && e.id === a[0].id); return i >= 0 && ents[i + 1] ? this.ename(ents[i + 1].id) : null; });
    L.def("ENTGET", (a) => { const id = a[0] instanceof Ename ? a[0].id : NaN; const e = this.dwg.get(id); return e ? this.entget(e) : null; });
    L.def("ENTMAKE", (a) => {
      if (!a.length || a[0] === null) return null;
      const items = toArray(a[0]); const type = String((items.find((x) => x instanceof Cons && x.car instanceof Int && x.car.v === 0) as Cons | undefined)?.cdr ?? "").toUpperCase();
      if (type === "LAYER") return this.makeLayer(items) ? a[0] : null;
      const ne = this.fromDxf(a[0]); if (!ne) { this.host.warn(`; entmake: ${type || "this entity type"} is not supported in Linea yet`); return null; }
      this.dwg.add(ne); return a[0];
    });
    L.def("ENTMAKEX", (a) => { const r = (L.get("ENTMAKE") as Builtin).fn(a, L) as Val; return r === null ? null : this.ename(this.lastEnt()!.id); });
    L.def("ENTMOD", (a) => {
      const items = toArray(a[0]); const en = (items.find((x) => x instanceof Cons && x.car instanceof Int && x.car.v === -1) as Cons | undefined)?.cdr;
      const e = en instanceof Ename ? this.dwg.get(en.id) : undefined; if (!e) return null;
      const ne = this.fromDxf(a[0], e); if (!ne) return null;
      const i = this.dwg.entities.findIndex((x) => x.id === e.id); this.dwg.entities[i] = { ...(ne as any), id: e.id, layer: ne.layer ?? e.layer } as Entity; this.dwg.layer(this.dwg.entities[i].layer);
      return a[0];
    });
    L.def("ENTUPD", (a) => a[0] ?? null);
    L.def("ENTDEL", (a) => {
      if (!(a[0] instanceof Ename)) throw new LispError(`bad argument type: lentityp ${show(a[0])}`); const id = a[0].id;
      const e = this.dwg.get(id); if (e) { this.deleted.set(id, e); this.dwg.remove(new Set([id])); return a[0]; }
      const d = this.deleted.get(id); if (d) { this.dwg.entities.push(d); this.dwg.entities.sort((x, y) => x.id - y.id); this.deleted.delete(id); return a[0]; }
      return null;
    });
    L.def("HANDENT", (a) => { const id = parseInt(str(a[0]), 16); return this.dwg.get(id) ? this.ename(id) : null; });
    L.def("REDRAW", () => { this.host.changed?.(); return null; });
    L.def("GRDRAW", () => null); L.def("GRVECS", () => null); L.def("GRCLEAR", () => null); L.def("GRTEXT", () => null);
    L.def("ALERT", (a) => { (this.host.alert ?? this.host.print)(show(a[0], true) + (this.host.alert ? "" : "\n")); return null; });

    // ----- tables
    L.def("TBLSEARCH", (a) => { const tb = str(a[0]).toUpperCase(), name = str(a[1]); return this.tblEntry(tb, name); });
    L.def("TBLNEXT", (a) => {
      const tb = str(a[0]).toUpperCase(); const names = this.tblNames(tb); let i = a[1] ? 0 : (this.tblIter.get(tb) ?? 0);
      if (i >= names.length) return null; this.tblIter.set(tb, i + 1); return this.tblEntry(tb, names[i]);
    });
    L.def("TBLOBJNAME", () => null);

    // ----- selection sets
    L.defg("SSGET", function* (a) { return yield* self.ssget(a); });
    L.def("SSADD", (a) => { if (!a.length) return new PickSet([]); const id = (a[0] as Ename).id; if (a[1] instanceof PickSet) { if (!a[1].ids.includes(id)) a[1].ids.push(id); return a[1]; } return new PickSet([id]); });
    L.def("SSDEL", (a) => { const s = a[1] as PickSet; const id = (a[0] as Ename).id; const i = s.ids.indexOf(id); if (i < 0) return null; s.ids.splice(i, 1); return s; });
    L.def("SSLENGTH", (a) => { if (!(a[0] instanceof PickSet)) throw new LispError(`bad argument type: lselsetp ${show(a[0])}`); return new Int(a[0].ids.length); });
    L.def("SSNAME", (a) => { if (!(a[0] instanceof PickSet)) throw new LispError(`bad argument type: lselsetp ${show(a[0])}`); const id = a[0].ids[num(a[1])]; return id === undefined ? null : this.ename(id); });
    L.def("SSMEMB", (a) => (a[1] instanceof PickSet && a[0] instanceof Ename && a[1].ids.includes(a[0].id) ? a[0] : null));
    L.def("SSSETFIRST", (a) => { this.ctx.selection.clear(); if (a[1] instanceof PickSet) a[1].ids.forEach((i) => this.ctx.selection.add(i)); this.host.changed?.(); return list(null, a[1] ?? null); });
    L.def("SSGETFIRST", () => list(null, this.ctx.selection.size ? new PickSet([...this.ctx.selection]) : null));
    L.def("SSNAMEX", (a) => { const s = a[0] as PickSet; return list(...s.ids.map((id) => list(new Int(1), this.ename(id), new Int(0)))); });

    // ----- input
    L.def("INITGET", (a) => { this.initBits = 0; this.initKw = []; for (const x of a) { if (isNum(x)) this.initBits = num(x); else if (typeof x === "string") this.initKw = x.split(/\s+/).filter(Boolean).filter((k, i, arr) => !arr.slice(0, i + 1).includes("_")).filter((k) => k !== "_"); } return null; });
    L.defg("GETPOINT", function* (a) { return yield* self.getPointLike(a, false); });
    L.defg("GETCORNER", function* (a) { return yield* self.getPointLike(a, true); });
    L.defg("GETINT", function* (a) { return yield* self.getNumber(a, "int"); });
    L.defg("GETREAL", function* (a) { return yield* self.getNumber(a, "real"); });
    L.defg("GETDIST", function* (a) { return yield* self.getNumber(a, "dist"); });
    L.defg("GETANGLE", function* (a) { return yield* self.getNumber(a, "angle"); });
    L.defg("GETORIENT", function* (a) { return yield* self.getNumber(a, "angle"); });
    L.defg("GETSTRING", function* (a) {
      self.takeInit(); const msg = (a.find((x) => typeof x === "string") as string) ?? "";
      const ans = (yield* self.ask({ kind: "text", prompt: msg })) as unknown as InputAnswer; return ans?.text ?? "";
    });
    L.defg("GETKWORD", function* (a) {
      const { bits, kw } = self.takeInit(); const msg = (a.find((x) => typeof x === "string") as string) ?? "";
      for (let k = 0; k < 50; k++) {
        const ans = (yield* self.ask({ kind: "text", prompt: msg, keywords: kw })) as unknown as InputAnswer;
        const text = ans?.text ?? ""; if (!text.trim()) { if (bits & 1) continue; return null; }
        const m = self.matchKw(text, kw); if (m) return m; self.host.warn("Invalid option keyword.");
      }
      return null;
    });
    L.defg("ENTSEL", function* (a) {
      const msg = (a.find((x) => typeof x === "string") as string) ?? "Select object: "; self.takeInit();
      for (let k = 0; k < 50; k++) {
        const ans = (yield* self.ask({ kind: "entity", prompt: msg })) as unknown as InputAnswer;
        if (!ans) return null;
        if (ans.id !== undefined && self.dwg.get(ans.id)) { const p = ans.pt ?? self.pointOn(self.dwg.get(ans.id)!); return list(self.ename(ans.id), list(p.x, p.y, 0)); }
        if (ans.pt) { const e = self.nearest(ans.pt); if (e) return list(self.ename(e.id), list(ans.pt.x, ans.pt.y, 0)); }
        self.host.warn("Missed, try again.");
      }
      return null;
    });
    L.defg("NENTSEL", function* (a) { return yield* L.apply(L.get("ENTSEL"), a); });

    // ----- command
    L.defg("COMMAND", function* (a) { return yield* self.commandCall(a, false); });
    L.defg("VL-CMDF", function* (a) { yield* self.commandCall(a, false); return T; });
    L.defg("COMMAND-S", function* (a) { return yield* self.commandCall(a, true); });
    L.def("ACAD_COLORDLG", (a) => (a[0] ?? null));
    L.def("VLAX-GET-ACAD-OBJECT", () => { throw new LispError("ActiveX (vla-/vlax-) functions are not available in Linea; use entget/entmod instead"); });
    void bool; void truthy;
  }

  private makeLayer(items: Val[]): boolean {
    const g = (c: number) => (items.find((x) => x instanceof Cons && x.car instanceof Int && x.car.v === c) as Cons | undefined)?.cdr;
    const name = g(2); if (typeof name !== "string" || !name) return false;
    const l = this.dwg.layer(name); const c = g(62); if (c !== undefined && isNum(c)) { const v = num(c); l.color = Math.max(1, Math.min(255, Math.abs(v))); l.visible = v >= 0; }
    const fl = g(70); if (fl !== undefined && isNum(fl)) l.locked = (num(fl) & 4) === 4;
    return true;
  }
  private tblNames(tb: string): string[] {
    if (tb === "LAYER") return this.dwg.layers.map((l) => l.name);
    if (tb === "LTYPE") return ["ByBlock", "ByLayer", "Continuous"];
    if (tb === "STYLE") return ["Standard"];
    if (tb === "DIMSTYLE") return ["Standard"];
    return [];
  }
  private tblEntry(tb: string, name: string): Val {
    const dp = (c: number, v: Val) => new Cons(new Int(c), v);
    const found = this.tblNames(tb).find((n) => n.toUpperCase() === name.toUpperCase()); if (!found) return null;
    if (tb === "LAYER") { const l = this.dwg.layers.find((x) => x.name === found)!; return list(dp(0, "LAYER"), dp(2, l.name), dp(70, new Int(l.locked ? 4 : 0)), dp(62, new Int(l.visible ? l.color : -l.color)), dp(6, "Continuous")); }
    if (tb === "LTYPE") return list(dp(0, "LTYPE"), dp(2, found), dp(70, new Int(0)), dp(3, found === "Continuous" ? "Solid line" : ""), dp(72, new Int(65)), dp(73, new Int(0)), dp(40, 0));
    if (tb === "STYLE") return list(dp(0, "STYLE"), dp(2, found), dp(70, new Int(0)), dp(40, 0), dp(41, 1), dp(50, 0), dp(3, "txt"), dp(4, ""));
    return list(dp(0, tb), dp(2, found), dp(70, new Int(0)));
  }

  private getvar(k: string): Val {
    const d = this.dwg; const b = bbox(d.entities);
    switch (k) {
      case "CLAYER": return d.current;
      case "INSUNITS": return new Int(UNITS_CODE[d.units] ?? 4);
      case "LASTPOINT": return list(this.ctx.last.x, this.ctx.last.y, 0);
      case "EXTMIN": return b ? list(b.x0, b.y0, 0) : list(0, 0, 0);
      case "EXTMAX": return b ? list(b.x1, b.y1, 0) : list(0, 0, 0);
      case "LIMMIN": return list(0, 0); case "LIMMAX": return b ? list(b.x1, b.y1) : list(420, 297);
      case "DWGNAME": return this.host.fileName?.() ?? "Untitled.dxf";
      case "DWGPREFIX": return ""; case "DWGTITLED": return new Int(this.host.fileName ? 1 : 0);
      case "ACADVER": return "Linea"; case "PRODUCT": return "Linea"; case "PROGRAM": return "linea"; case "PLATFORM": return "Linea (web)";
      case "CDATE": { const n = new Date(); const p = (x: number, w = 2) => String(x).padStart(w, "0"); return Number(`${n.getFullYear()}${p(n.getMonth() + 1)}${p(n.getDate())}.${p(n.getHours())}${p(n.getMinutes())}${p(n.getSeconds())}`); }
      case "DATE": return Date.now() / 86400000 + 2440587.5;
      case "MILLISECS": return new Int(Math.floor(performance.now()) | 0);
      case "VIEWCTR": return b ? list((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2, 0) : list(0, 0, 0);
      case "VIEWSIZE": return b ? Math.max(b.y1 - b.y0, 1) : 100;
      case "PICKADD": return new Int(1); case "TILEMODE": return new Int(1); case "CVPORT": return new Int(2);
      case "SNAPANG": return 0; case "SNAPBASE": return list(0, 0);
      case "TEXTEVAL": return new Int(0); case "DIMZIN": return new Int(8);
    }
    if (/^USER[IRS][1-5]$/.test(k)) return this.vars.get(k) ?? (k[4] === "I" ? new Int(0) : k[4] === "R" ? 0 : "");
    return this.vars.has(k) ? this.vars.get(k)! : (this.L.syms.get(k)?.value !== undefined && ["LUNITS", "LUPREC"].includes(k) ? this.L.get(k) : null);
  }
  private setvar(k: string, v: Val): Val {
    if (k === "CLAYER") { const n = str(v); if (!this.dwg.layers.some((l) => l.name.toUpperCase() === n.toUpperCase())) throw new LispError(`setvar rejected: no layer named ${n}`); this.dwg.current = this.dwg.layers.find((l) => l.name.toUpperCase() === n.toUpperCase())!.name; return v; }
    if (k === "INSUNITS") { const name = Object.entries(UNITS_CODE).find(([, c]) => c === num(v))?.[0]; if (name) this.dwg.units = name; return v; }
    if (k === "LUNITS" || k === "LUPREC") this.L.set(k, v);
    if (["ACADVER", "DWGNAME", "DWGPREFIX", "CDATE", "DATE", "EXTMIN", "EXTMAX", "PRODUCT", "PLATFORM"].includes(k)) throw new LispError(`setvar rejected: ${k} is read-only`);
    this.vars.set(k, v); return v;
  }

  private *ssget(a: Val[]): Gen {
    const dwg = this.dwg; let mode: string | null = null; let i = 0;
    if (typeof a[0] === "string") { mode = a[0].replace(/^_/, "").toUpperCase(); i = 1; }
    const filterArg = a.length > i && a[a.length - 1] instanceof Cons && !(toArray(a[a.length - 1])[0] !== undefined && isNum(toArray(a[a.length - 1])[0])) ? a[a.length - 1] : null;
    const pass = (e: Entity) => this.visible(e) && (!filterArg || this.matchFilter(e, filterArg));
    const pts = a.slice(i).filter((x) => x !== filterArg && x instanceof Cons).map((x) => { const q = ptOf(x); return P(q[0], q[1]); });
    const ids = (es: Entity[]) => this.ss(es.filter(pass).map((e) => e.id));
    switch (mode) {
      case "X": case "A": case "ALL": return ids(dwg.entities);
      case "I": return this.ctx.selection.size ? ids([...this.ctx.selection].map((id) => dwg.get(id)!).filter(Boolean)) : null;
      case "L": { const e = this.lastEnt(); return e ? ids([e]) : null; }
      case "P": return ids(this.prevSel.map((id) => dwg.get(id)!).filter(Boolean));
      case "W": case "C": return ids(dwg.entities.filter((e) => this.inWindow(e, pts[0], pts[1], mode === "C")));
      case "WP": case "CP": return ids(dwg.entities.filter((e) => { const bb = bbox([e]); if (!bb) return false; const cs = [P(bb.x0, bb.y0), P(bb.x1, bb.y0), P(bb.x1, bb.y1), P(bb.x0, bb.y1)]; return mode === "WP" ? cs.every((c) => insideLoops(c, [pts])) : cs.some((c) => insideLoops(c, [pts])) || pts.some((p) => insideLoops(p, [cs])); }));
      case "F": return ids(dwg.entities.filter((e) => { for (let k = 0; k + 1 < pts.length; k++) for (let s = 0; s <= 50; s++) { const q = P(pts[k].x + (pts[k + 1].x - pts[k].x) * s / 50, pts[k].y + (pts[k + 1].y - pts[k].y) * s / 50); if (hitDist(e, q) <= this.tol()) return true; } return false; }));
    }
    if (!mode && pts.length === 1) { const e = this.nearest(pts[0]); return e && pass(e) ? ids([e]) : null; }
    // Interactive: take the current selection (pick-first), or ask the person to select.
    if (this.ctx.selection.size && mode !== ":S" && !mode?.startsWith("+")) return ids([...this.ctx.selection].map((id) => dwg.get(id)!).filter(Boolean));
    const ans = (yield* this.ask({ kind: "select", prompt: "Select objects: ", single: !!mode && mode.includes(":S") })) as unknown as InputAnswer;
    if (!ans?.ids?.length) return null;
    return ids(ans.ids.map((id) => dwg.get(id)!).filter(Boolean));
  }
}

function cmpNum(a: number, b: number, op: string): boolean {
  switch (op) { case "*": return true; case "!=": case "/=": case "<>": return a !== b; case "<": return a < b; case "<=": return a <= b; case ">": return a > b; case ">=": return a >= b; default: return Math.abs(a - b) < 1e-9; }
}
