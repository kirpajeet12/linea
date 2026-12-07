// Linea LISP: an AutoLISP-compatible interpreter, written from scratch.
//
// Sandboxed by design: a program can only touch what the interpreter hands it.
// There is no JavaScript eval, no network, no real file system. `load` and
// `open` only see the in-memory files the user loaded with APPLOAD (or that a
// program wrote with `open "w"`). Every evaluation step is counted, so an
// endless loop stops with an error instead of freezing the app, and the host
// can cancel a running program (Esc).
//
// Like AutoLISP: symbols are case-insensitive, scope is dynamic (defun locals
// after "/"), integers and reals are different types ((/ 7 2) is 3), an unset
// symbol is nil, and angles are radians.
//
// Evaluation runs as a generator so a program can stop and wait for the user
// (getpoint, entsel, ssget...) without blocking the browser: the generator
// yields a Promise and the driver resumes it with the answer.

// ---------------------------------------------------------------- types
export class Sym { constructor(public name: string) {} value: Val = null; bound = false }
export class Int { constructor(public v: number) {} }
export class Cons { constructor(public car: Val, public cdr: Val) {} }
export class Ename { constructor(public id: number) {} }
export class PickSet { constructor(public ids: number[]) {} }
export class LFile { pos = 0; constructor(public name: string, public mode: "r" | "w" | "a", public lines: string[], public open = true) {} }
export class Lambda { constructor(public params: Sym[], public locals: Sym[], public body: Val[], public name = "") {} }
export class CatchErr { constructor(public msg: string) {} }
export type Gen = Generator<Promise<unknown>, Val, unknown>;
export class Builtin {
  constructor(public name: string, public fn: (a: Val[], L: Lisp) => Val | Gen, public gen = false) {}
}
export type Val = null | number | string | Sym | Int | Cons | Ename | PickSet | LFile | Lambda | Builtin | CatchErr;

/** An AutoLISP error. `quiet` errors (exit, cancel) are not printed as "; error:". */
export class LispError extends Error { constructor(msg: string, public quiet = false) { super(msg); } }

export interface LispLimits { maxSteps: number; maxDepth: number; maxString: number }

// ---------------------------------------------------------------- helpers
export const int = (n: number) => new Int(n | 0);
export const isNum = (v: Val): v is number | Int => typeof v === "number" || v instanceof Int;
export const num = (v: Val, fn = "argument"): number => {
  if (typeof v === "number") return v; if (v instanceof Int) return v.v;
  throw new LispError(`bad argument type: numberp: ${show(v)}${fn !== "argument" ? ` (${fn})` : ""}`);
};
export const str = (v: Val): string => { if (typeof v === "string") return v; throw new LispError(`bad argument type: stringp ${show(v)}`); };
export function list(...xs: Val[]): Val { let r: Val = null; for (let i = xs.length - 1; i >= 0; i--) r = new Cons(xs[i], r); return r; }
export function toArray(v: Val): Val[] {
  const out: Val[] = []; let c = v;
  while (c instanceof Cons) { out.push(c.car); c = c.cdr; }
  if (c !== null) throw new LispError(`bad list: ${show(v)}`);
  return out;
}
export const isList = (v: Val) => v === null || v instanceof Cons;
export const truthy = (v: Val) => v !== null;
/** A 2D/3D point list -> numbers. */
export function ptOf(v: Val, what = "point"): [number, number, number] {
  const a = v instanceof Cons ? toArray(v) : [];
  if (a.length < 2 || !isNum(a[0]) || !isNum(a[1])) throw new LispError(`bad argument type: ${what}: ${show(v)}`);
  return [num(a[0]), num(a[1]), a.length > 2 && isNum(a[2]) ? num(a[2]) : 0];
}
export const pt = (x: number, y: number, z = 0) => list(x, y, z);
export const pt2 = (x: number, y: number) => list(x, y);

// ---------------------------------------------------------------- reader
function readWith(src: string, intern: (s: string) => Sym, out: Val[], i: number, n: number): Val[] {
  const ws = () => {
    for (;;) {
      while (i < n && /\s/.test(src[i])) i++;
      if (src[i] === ";") {
        if (src[i + 1] === "|") { const e = src.indexOf("|;", i + 2); i = e < 0 ? n : e + 2; }
        else { while (i < n && src[i] !== "\n") i++; }
        continue;
      }
      break;
    }
  };
  const QUOTE = intern("QUOTE");
  const readOne = (): Val => {
    ws(); if (i >= n) throw new LispError("malformed list on input");
    const c = src[i];
    if (c === "(") {
      i++; const items: Val[] = []; let tail: Val = null;
      for (;;) {
        ws(); if (i >= n) throw new LispError("malformed list on input (missing \")\")");
        if (src[i] === ")") { i++; break; }
        if (src[i] === "." && /[\s()]/.test(src[i + 1] ?? " ")) { i++; tail = readOne(); ws(); if (src[i] !== ")") throw new LispError("malformed dotted pair"); i++; break; }
        items.push(readOne());
      }
      let r = tail; for (let k = items.length - 1; k >= 0; k--) r = new Cons(items[k], r); return r;
    }
    if (c === ")") { i++; throw new LispError("extra right paren on input"); }
    if (c === "'") { i++; return list(QUOTE, readOne()); }
    if (c === '"') {
      i++; let s = "";
      while (i < n && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < n) {
          const e = src[++i]; i++;
          if (e === "n") s += "\n"; else if (e === "t") s += "\t"; else if (e === "r") s += "\r"; else if (e === "e") s += "\x1b";
          else if (/[0-7]/.test(e)) { let o = e; while (o.length < 3 && /[0-7]/.test(src[i])) o += src[i++]; s += String.fromCharCode(parseInt(o, 8)); }
          else s += e;
        } else s += src[i++];
      }
      if (i >= n) throw new LispError("malformed string on input"); i++; return s;
    }
    let j = i; while (j < n && !/[\s()'";]/.test(src[j])) j++;
    const tok = src.slice(i, j); i = j;
    if (/^[+-]?\d+$/.test(tok)) { const v = parseInt(tok, 10); return Math.abs(v) <= 2147483647 ? new Int(v) : v; }
    if (/^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/.test(tok)) return parseFloat(tok);
    if (/^nil$/i.test(tok)) return null;
    return intern(tok.toUpperCase());
  };
  for (;;) { ws(); if (i >= n) break; out.push(readOne()); }
  return out;
}

// ---------------------------------------------------------------- printer
export function fmtReal(v: number): string {
  if (!isFinite(v)) return v > 0 ? "1.#INF" : v < 0 ? "-1.#INF" : "-1.#IND";
  if (Number.isInteger(v) && Math.abs(v) < 1e15) return v.toFixed(1);
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-4 || a >= 1e15)) return v.toExponential(5).replace(/\.?0+e/, "e").replace(/e([+-])(\d)$/, "e$10$2").replace(/e\+?/, "e+").replace("e+-", "e-");
  return String(Number(v.toPrecision(6)));
}
export function show(v: Val, princ = false): string {
  if (v === null) return "nil";
  if (typeof v === "number") return fmtReal(v);
  if (typeof v === "string") return princ ? v : '"' + v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\x1b/g, "\\e") + '"';
  if (v instanceof Int) return String(v.v);
  if (v instanceof Sym) return v.name;
  if (v instanceof Ename) return `<Entity name: ${(0x7ff700000000 + v.id).toString(16)}>`;
  if (v instanceof PickSet) return `<Selection set: ${v.ids.length}>`;
  if (v instanceof LFile) return `#<file "${v.name}">`;
  if (v instanceof Builtin) return `#<SUBR @linea ${v.name}>`;
  if (v instanceof Lambda) return v.name ? `#<USUBR @linea ${v.name}>` : "#<USUBR @linea -lambda->";
  if (v instanceof CatchErr) return `#<%catch-all-apply-error%>`;
  const parts: string[] = []; let c: Val = v; let guard = 0;
  while (c instanceof Cons) { parts.push(show(c.car, princ)); c = c.cdr; if (++guard > 100000) { parts.push("..."); c = null; break; } }
  return "(" + parts.join(" ") + (c !== null ? " . " + show(c, princ) : "") + ")";
}

// ---------------------------------------------------------------- interpreter
export interface LispIO {
  /** Text written by princ/prin1/print/prompt/terpri. */
  out(text: string): void;
}

export class Lisp {
  syms = new Map<string, Sym>();
  steps = 0; depth = 0; cancelled = false;
  limits: LispLimits = { maxSteps: 20_000_000, maxDepth: 1000, maxString: 4_000_000 };
  /** In-memory files: the only "disk" a program can see. Keys are lower-case names. */
  files = new Map<string, string>();
  io: LispIO = { out: () => {} };
  T: Sym; QUOTE: Sym; LAMBDA: Sym; SLASH: Sym;

  constructor() {
    this.T = this.intern("T"); this.T.value = this.T; this.T.bound = true;
    this.QUOTE = this.intern("QUOTE"); this.LAMBDA = this.intern("LAMBDA"); this.SLASH = this.intern("/");
    installCore(this);
  }

  intern(name: string): Sym { const k = name.toUpperCase(); let s = this.syms.get(k); if (!s) { s = new Sym(k); this.syms.set(k, s); } return s; }
  read(src: string): Val[] { return readWith(src, (s) => this.intern(s), [], 0, src.length); }
  set(name: string, v: Val) { const s = this.intern(name); s.value = v; s.bound = true; }
  get(name: string): Val { return this.intern(name).value; }
  def(name: string, fn: (a: Val[], L: Lisp) => Val, ) { this.set(name, new Builtin(name.toUpperCase(), fn)); }
  defg(name: string, fn: (a: Val[], L: Lisp) => Gen) { this.set(name, new Builtin(name.toUpperCase(), fn, true)); }

  private tick() {
    if (++this.steps > this.limits.maxSteps) throw new LispError(`program stopped after ${this.limits.maxSteps.toLocaleString("en")} steps (endless loop?)`);
    if (this.cancelled) throw new LispError("Function cancelled", true);
  }

  *eval(x: Val): Gen {
    this.tick();
    if (x instanceof Sym) return x.value;
    if (!(x instanceof Cons)) return x;
    const head = x.car;
    if (head instanceof Sym) {
      const sf = SPECIAL[head.name];
      if (sf && !(head.value instanceof Lambda)) return yield* sf(this, x.cdr);
    }
    const f = head instanceof Sym ? head.value : head instanceof Cons ? yield* this.eval(head) : head;
    const args: Val[] = []; let c = x.cdr;
    while (c instanceof Cons) { args.push(yield* this.eval(c.car)); c = c.cdr; }
    if (f instanceof Builtin || f instanceof Lambda || f instanceof Cons) return yield* this.apply(f, args);
    throw new LispError(`no function definition: ${head instanceof Sym ? head.name : show(head)}`);
  }

  *apply(f: Val, args: Val[]): Gen {
    if (f instanceof Sym) f = f.value;
    if (f instanceof Builtin) { const r = f.fn(args, this); return f.gen ? yield* (r as Gen) : (r as Val); }
    if (f instanceof Cons && f.car === this.LAMBDA) f = lambdaOf(this, f.cdr, "");
    if (!(f instanceof Lambda)) throw new LispError(`bad function: ${show(f)}`);
    if (args.length > f.params.length) throw new LispError(`too many arguments${f.name ? `: ${f.name}` : ""}`);
    if (args.length < f.params.length) throw new LispError(`too few arguments${f.name ? `: ${f.name}` : ""}`);
    if (++this.depth > this.limits.maxDepth) { this.depth--; throw new LispError("stack overflow (recursion too deep)"); }
    // Dynamic scope: save, bind, run, restore.
    const saved: [Sym, Val, boolean][] = [];
    for (const s of f.params) saved.push([s, s.value, s.bound]);
    for (const s of f.locals) saved.push([s, s.value, s.bound]);
    f.params.forEach((s, i) => { s.value = args[i]; s.bound = true; });
    for (const s of f.locals) { s.value = null; s.bound = true; }
    try { let r: Val = null; for (const b of f.body) r = yield* this.eval(b); return r; }
    finally { for (let i = saved.length - 1; i >= 0; i--) { const [s, v, b] = saved[i]; s.value = v; s.bound = b; } this.depth--; }
  }

  /** Run source to completion. `ask` answers each Promise the program waits on. */
  async run(src: string): Promise<Val> {
    const forms = this.read(src); let r: Val = null;
    for (const f of forms) r = await this.drive(this.eval(f));
    return r;
  }
  async drive(g: Gen): Promise<Val> {
    let step = g.next();
    while (!step.done) {
      let answer: unknown, failed = false, err: unknown;
      try { answer = await step.value; } catch (e) { failed = true; err = e; }
      step = failed ? g.throw(err) : g.next(answer);
    }
    return step.value;
  }
  /** Run with no waiting allowed (tests, pure code). Throws if the program asks for input. */
  runSync(src: string): Val {
    let r: Val = null;
    for (const f of this.read(src)) { const g = this.eval(f); const s = g.next(); if (!s.done) throw new LispError("this program waits for input"); r = s.value; }
    return r;
  }
  /** Call a LISP function value from the host. */
  call(f: Val, args: Val[]): Promise<Val> { return this.drive(this.apply(f, args)); }
  resetCounters() { this.steps = 0; this.depth = 0; this.cancelled = false; }
}

function lambdaOf(L: Lisp, spec: Val, name: string): Lambda {
  if (!(spec instanceof Cons)) throw new LispError("bad lambda / defun");
  const argl = toArray(spec.car); const params: Sym[] = [], locals: Sym[] = []; let inLocals = false;
  for (const a of argl) {
    if (!(a instanceof Sym)) throw new LispError(`bad argument list: ${show(spec.car)}`);
    if (a === L.SLASH) { inLocals = true; continue; }
    (inLocals ? locals : params).push(a);
  }
  return new Lambda(params, locals, toArray(spec.cdr), name);
}

// ---------------------------------------------------------------- special forms
type SF = (L: Lisp, args: Val) => Gen;
const SPECIAL: Record<string, SF> = {
  *QUOTE(_L, a) { return (a as Cons).car; },
  *FUNCTION(L, a) { const v = (a as Cons).car; return v instanceof Cons && v.car === L.LAMBDA ? lambdaOf(L, v.cdr, "") : v; },
  *SETQ(L, a) {
    let r: Val = null; let c = a;
    while (c instanceof Cons) {
      const s = c.car; if (!(s instanceof Sym)) throw new LispError(`bad argument type: symbolp ${show(s)}`);
      if (s === L.T) throw new LispError("attempt to set constant T");
      if (!(c.cdr instanceof Cons)) throw new LispError("too few arguments: SETQ");
      r = yield* L.eval(c.cdr.car); s.value = r; s.bound = true; c = c.cdr.cdr;
    }
    return r;
  },
  *DEFUN(L, a) {
    const c = a as Cons; const name = c.car; if (!(name instanceof Sym)) throw new LispError("bad DEFUN name");
    name.value = lambdaOf(L, c.cdr, name.name); name.bound = true; return name;
  },
  *["DEFUN-Q"](L, a) { return yield* SPECIAL.DEFUN(L, a); },
  *LAMBDA(L, a) { return lambdaOf(L, a, ""); },
  *IF(L, a) {
    const [t, th, el, ...extra] = toArray(a); if (extra.length) throw new LispError("too many arguments: IF");
    return truthy(yield* L.eval(t)) ? yield* L.eval(th) : el === undefined ? null : yield* L.eval(el);
  },
  *COND(L, a) {
    for (const clause of toArray(a)) {
      const cl = toArray(clause); const t = yield* L.eval(cl[0]);
      if (truthy(t)) { let r: Val = t; for (const b of cl.slice(1)) r = yield* L.eval(b); return r; }
    }
    return null;
  },
  *PROGN(L, a) { let r: Val = null; for (const b of toArray(a)) r = yield* L.eval(b); return r; },
  *AND(L, a) { for (const b of toArray(a)) if (!truthy(yield* L.eval(b))) return null; return L.T; },
  *OR(L, a) { for (const b of toArray(a)) if (truthy(yield* L.eval(b))) return L.T; return null; },
  *WHILE(L, a) {
    const [t, ...body] = toArray(a); let r: Val = null;
    while (truthy(yield* L.eval(t))) for (const b of body) r = yield* L.eval(b);
    return r;
  },
  *REPEAT(L, a) {
    const [n, ...body] = toArray(a); const k = num(yield* L.eval(n)); let r: Val = null;
    for (let i = 0; i < k; i++) for (const b of body) r = yield* L.eval(b);
    return r;
  },
  *FOREACH(L, a) {
    const [s, lst, ...body] = toArray(a); if (!(s instanceof Sym)) throw new LispError("bad FOREACH variable");
    const items = toArray(yield* L.eval(lst)); const old = s.value, ob = s.bound; let r: Val = null;
    try { for (const it of items) { s.value = it; s.bound = true; for (const b of body) r = yield* L.eval(b); } }
    finally { s.value = old; s.bound = ob; }
    return r;
  },
};

// ---------------------------------------------------------------- core builtins
function arith(args: Val[], op: (a: number, b: number) => number, intOp: (a: number, b: number) => number, unit: number): Val {
  if (!args.length) return new Int(unit);
  let isInt = args.every((x) => x instanceof Int); let acc = num(args[0]);
  if (args.length === 1) return isInt ? new Int(intOp(unit, acc) | 0) : op(unit, acc);
  for (const x of args.slice(1)) acc = isInt ? intOp(acc, num(x)) | 0 : op(acc, num(x));
  return isInt ? new Int(acc) : acc;
}
const wrapNum = (v: number, asInt: boolean): Val => (asInt ? new Int(v | 0) : v);

export function equalVal(a: Val, b: Val, fuzz = 0): boolean {
  if (isNum(a) && isNum(b)) return Math.abs(num(a) - num(b)) <= fuzz;
  if (a instanceof Cons && b instanceof Cons) return equalVal(a.car, b.car, fuzz) && equalVal(a.cdr, b.cdr, fuzz);
  if (a instanceof Ename && b instanceof Ename) return a.id === b.id;
  return a === b;
}
const eqVal = (a: Val, b: Val) => (a instanceof Int && b instanceof Int ? a.v === b.v : typeof a === "number" && typeof b === "number" ? a === b : a instanceof Ename && b instanceof Ename ? a.id === b.id : a === b);

/** AutoLISP wildcard match (wcmatch). Patterns separated by commas; # @ . * ? ~ [...] ` */
export function wcmatch(s: string, pattern: string): boolean {
  const pats: string[] = []; let cur = "";
  for (let i = 0; i < pattern.length; i++) { const c = pattern[i]; if (c === "`") { cur += c + (pattern[++i] ?? ""); continue; } if (c === ",") { pats.push(cur); cur = ""; } else cur += c; }
  pats.push(cur);
  const one = (p: string): boolean => {
    let neg = false; if (p.startsWith("~")) { neg = true; p = p.slice(1); }
    let re = "";
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === "`") { re += (p[++i] ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
      else if (c === "#") re += "\\d"; else if (c === "@") re += "[A-Za-z]"; else if (c === ".") re += "[^A-Za-z0-9]";
      else if (c === "*") re += ".*"; else if (c === "?") re += ".";
      else if (c === "[") { const e = p.indexOf("]", i + 2); if (e < 0) { re += "\\["; continue; } let body = p.slice(i + 1, e); let neg2 = false; if (body.startsWith("~")) { neg2 = true; body = body.slice(1); } re += "[" + (neg2 ? "^" : "") + body.replace(/[\\\]^]/g, "\\$&") + "]"; i = e; }
      else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    const m = new RegExp("^" + re + "$").test(s); return neg ? !m : m;
  };
  return pats.some(one);
}

export function rtos(v: number, mode = 2, prec = 4): string {
  const fix = (x: number) => { const s = x.toFixed(Math.max(0, Math.min(15, prec))); return s === "-0" || /^-0\.0*$/.test(s) ? s.slice(1) : s; };
  switch (mode) {
    case 1: return v.toExponential(Math.max(0, prec)).replace(/e([+-])(\d)$/, "E$1$2").replace("e", "E").replace(/E\+?(-?)(\d+)$/, (_, sg, d) => `E${sg || "+"}${d.padStart(2, "0")}`);
    case 3: { const ft = Math.trunc(v / 12), inch = v - ft * 12; return `${ft}'-${fix(Math.abs(inch))}"`; }
    case 4: case 5: {
      const den = 2 ** Math.max(0, Math.min(8, prec)); const neg = v < 0; let a = Math.abs(v);
      let whole = Math.floor(a), frac = Math.round((a - whole) * den); if (frac === den) { whole++; frac = 0; }
      let g = frac, d = den; while (g && d % 2 === 0 && g % 2 === 0) { g /= 2; d /= 2; }
      const fs = frac ? `${frac === 0 ? "" : ""}${g}/${d}` : "";
      if (mode === 5) return (neg ? "-" : "") + (whole ? String(whole) : "") + (fs ? (whole ? " " : "") + fs : whole ? "" : "0");
      const ft = Math.floor(whole / 12), inch = whole % 12;
      return (neg ? "-" : "") + `${ft}'-${inch}${fs ? " " + fs : ""}"`;
    }
    default: return fix(v);
  }
}
export function angtos(r: number, mode = 0, prec = 4): string {
  const d = ((((r * 180) / Math.PI) % 360) + 360) % 360;
  const fix = (x: number) => x.toFixed(Math.max(0, Math.min(15, prec)));
  switch (mode) {
    case 1: { const dd = Math.floor(d), mm = Math.floor((d - dd) * 60), ss = (d - dd - mm / 60) * 3600; return `${dd}d${mm}'${ss.toFixed(Math.max(0, prec - 4))}"`; }
    case 2: return fix((d / 360) * 400) + "g";
    case 3: return fix((d * Math.PI) / 180) + "r";
    case 4: { // surveyor's
      const b = ((90 - d) % 360 + 360) % 360; const ns = b <= 90 || b >= 270 ? "N" : "S"; const ew = b <= 180 ? "E" : "W";
      const a = ns === "N" ? (b <= 90 ? b : 360 - b) : Math.abs(180 - b); return `${ns} ${fix(a)}d ${ew}`;
    }
    default: return fix(d);
  }
}

function installCore(L: Lisp) {
  const T = L.T;
  const bool = (b: boolean): Val => (b ? T : null);
  L.set("PI", Math.PI);
  L.set("PAUSE", "\\"); // AutoLISP's pause marker (a lone backslash)

  // ----- arithmetic
  L.def("+", (a) => arith(a, (x, y) => x + y, (x, y) => x + y, 0));
  L.def("-", (a) => arith(a, (x, y) => x - y, (x, y) => x - y, 0));
  L.def("*", (a) => arith(a, (x, y) => x * y, (x, y) => Math.imul(x, y), 1));
  L.def("/", (a) => {
    if (a.length === 1) return a[0] instanceof Int ? a[0] : num(a[0]);
    return arith(a, (x, y) => { if (y === 0) throw new LispError("divide by zero"); return x / y; }, (x, y) => { if (y === 0) throw new LispError("divide by zero"); return Math.trunc(x / y); }, 1);
  });
  L.def("1+", (a) => wrapNum(num(a[0]) + 1, a[0] instanceof Int));
  L.def("1-", (a) => wrapNum(num(a[0]) - 1, a[0] instanceof Int));
  L.def("ABS", (a) => wrapNum(Math.abs(num(a[0])), a[0] instanceof Int));
  L.def("REM", (a) => arith(a, (x, y) => { if (y === 0) throw new LispError("divide by zero"); return x % y; }, (x, y) => { if (y === 0) throw new LispError("divide by zero"); return x % y; }, 0));
  L.def("MIN", (a) => { const r = Math.min(...a.map((x) => num(x))); return a.every((x) => x instanceof Int) ? new Int(r) : r; });
  L.def("MAX", (a) => { const r = Math.max(...a.map((x) => num(x))); return a.every((x) => x instanceof Int) ? new Int(r) : r; });
  L.def("GCD", (a) => { let x = Math.abs(num(a[0])), y = Math.abs(num(a[1])); while (y) [x, y] = [y, x % y]; return new Int(x); });
  L.def("LCM", (a) => { const x = Math.abs(num(a[0])), y = Math.abs(num(a[1])); let p = x, q = y; while (q) [p, q] = [q, p % q]; return new Int(p ? (x / p) * y : 0); });
  L.def("FIX", (a) => new Int(Math.trunc(num(a[0]))));
  L.def("FLOAT", (a) => num(a[0]));
  L.def("SQRT", (a) => { const v = num(a[0]); if (v < 0) throw new LispError("function undefined for argument: " + show(a[0])); return Math.sqrt(v); });
  L.def("SIN", (a) => Math.sin(num(a[0])));
  L.def("COS", (a) => Math.cos(num(a[0])));
  L.def("ATAN", (a) => (a.length > 1 ? Math.atan2(num(a[0]), num(a[1])) : Math.atan(num(a[0]))));
  L.def("EXP", (a) => Math.exp(num(a[0])));
  L.def("LOG", (a) => { const v = num(a[0]); if (v <= 0) throw new LispError("function undefined for argument: " + show(a[0])); return Math.log(v); });
  L.def("EXPT", (a) => { const r = Math.pow(num(a[0]), num(a[1])); return a[0] instanceof Int && a[1] instanceof Int ? new Int(Math.trunc(r)) : r; });
  L.def("~", (a) => new Int(~num(a[0])));
  L.def("LOGAND", (a) => new Int(a.reduce<number>((x, y) => x & num(y), -1)));
  L.def("LOGIOR", (a) => new Int(a.reduce<number>((x, y) => x | num(y), 0)));
  L.def("LSH", (a) => { const n = num(a[0]), k = num(a[1] ?? new Int(0)); return new Int(k >= 0 ? n << k : n >>> -k); });
  L.def("BOOLE", (a) => {
    // Truth table bits: 1 = both set, 2 = only first, 4 = only second, 8 = neither.
    const op = num(a[0]); let r = num(a[1]);
    for (const x of a.slice(2)) {
      const b = num(x); let v = 0;
      for (let bit = 0; bit < 32; bit++) { const i1 = (r >>> bit) & 1, i2 = (b >>> bit) & 1; const k = i1 && i2 ? 1 : i1 ? 2 : i2 ? 4 : 8; if (op & k) v |= 1 << bit; }
      r = v | 0;
    }
    return new Int(r);
  });
  L.def("ZEROP", (a) => bool(num(a[0]) === 0));
  L.def("MINUSP", (a) => bool(num(a[0]) < 0));
  L.def("NUMBERP", (a) => bool(isNum(a[0])));

  // ----- comparison
  const cmp = (name: string, f: (x: Val, y: Val) => boolean) => L.def(name, (a) => { for (let i = 0; i < a.length - 1; i++) if (!f(a[i], a[i + 1])) return null; return T; });
  const key = (v: Val) => (typeof v === "string" ? v : num(v));
  cmp("=", (x, y) => key(x) === key(y));
  cmp("<", (x, y) => key(x) < key(y)); cmp(">", (x, y) => key(x) > key(y));
  cmp("<=", (x, y) => key(x) <= key(y)); cmp(">=", (x, y) => key(x) >= key(y));
  L.def("/=", (a) => bool(a.length < 2 || key(a[0]) !== key(a[1])));
  L.def("EQ", (a) => bool(eqVal(a[0], a[1])));
  L.def("EQUAL", (a) => bool(equalVal(a[0], a[1], a[2] !== undefined ? num(a[2]) : 0)));
  L.def("NOT", (a) => bool(a[0] === null)); L.def("NULL", (a) => bool(a[0] === null));

  // ----- lists
  const car = (v: Val): Val => { if (v === null) return null; if (v instanceof Cons) return v.car; throw new LispError(`bad argument type: consp ${show(v)}`); };
  const cdr = (v: Val): Val => { if (v === null) return null; if (v instanceof Cons) return v.cdr; throw new LispError(`bad argument type: consp ${show(v)}`); };
  L.def("CAR", (a) => car(a[0])); L.def("CDR", (a) => cdr(a[0]));
  for (const p of ["aa", "ad", "da", "dd", "aaa", "aad", "ada", "add", "daa", "dad", "dda", "ddd", "aaaa", "aadd", "adda", "addd", "dadd", "dddd", "adad", "daad"]) {
    L.def(`C${p.toUpperCase()}R`, (a) => { let v = a[0]; for (let i = p.length - 1; i >= 0; i--) v = p[i] === "a" ? car(v) : cdr(v); return v; });
  }
  L.def("CONS", (a) => new Cons(a[0], a[1] ?? null));
  L.def("LIST", (a) => list(...a));
  L.def("APPEND", (a) => { const all: Val[] = []; for (const x of a) all.push(...toArray(x)); return list(...all); });
  L.def("REVERSE", (a) => list(...toArray(a[0]).reverse()));
  L.def("LENGTH", (a) => new Int(toArray(a[0]).length));
  L.def("NTH", (a) => toArray(a[1])[num(a[0])] ?? null);
  L.def("LAST", (a) => { const x = toArray(a[0]); return x.length ? x[x.length - 1] : null; });
  L.def("MEMBER", (a) => { let c = a[1]; while (c instanceof Cons) { if (equalVal(c.car, a[0])) return c; c = c.cdr; } return null; });
  L.def("ASSOC", (a) => { for (const x of toArray(a[1])) if (x instanceof Cons && equalVal(x.car, a[0])) return x; return null; });
  L.def("SUBST", (a) => { const rep = (v: Val): Val => (equalVal(v, a[1]) ? a[0] : v instanceof Cons ? new Cons(rep(v.car), rep(v.cdr)) : v); return rep(a[2]); });
  L.def("LISTP", (a) => bool(isList(a[0]))); L.def("VL-CONSP", (a) => bool(a[0] instanceof Cons));
  L.def("ATOM", (a) => bool(!(a[0] instanceof Cons)));
  L.def("VL-LIST*", (a) => { let r = a[a.length - 1] ?? null; for (let i = a.length - 2; i >= 0; i--) r = new Cons(a[i], r); return r; });
  L.def("VL-LIST-LENGTH", (a) => { try { return new Int(toArray(a[0]).length); } catch { return null; } });
  L.def("VL-POSITION", (a) => { const i = toArray(a[1]).findIndex((x) => equalVal(x, a[0])); return i < 0 ? null : new Int(i); });
  L.def("VL-REMOVE", (a) => list(...toArray(a[1]).filter((x) => !equalVal(x, a[0]))));
  L.def("ACAD_STRLSORT", (a) => list(...toArray(a[0]).map(str).sort()));
  L.def("TYPE", (a) => {
    const v = a[0];
    const t = v === null ? null : v instanceof Int ? "INT" : typeof v === "number" ? "REAL" : typeof v === "string" ? "STR" : v instanceof Sym ? "SYM" : v instanceof Cons ? "LIST"
      : v instanceof Ename ? "ENAME" : v instanceof PickSet ? "PICKSET" : v instanceof LFile ? "FILE" : v instanceof Builtin ? "SUBR" : v instanceof Lambda ? "USUBR" : "VARIANT";
    return t ? L.intern(t) : null;
  });

  // ----- higher order
  L.defg("APPLY", function* (a, L) { return yield* L.apply(a[0], toArray(a[1])); });
  L.defg("MAPCAR", function* (a, L) {
    const lists = a.slice(1).map(toArray); const n = Math.min(...lists.map((l) => l.length)); const out: Val[] = [];
    for (let i = 0; i < n; i++) out.push(yield* L.apply(a[0], lists.map((l) => l[i])));
    return list(...out);
  });
  const filt = (keep: boolean) => function* (a: Val[], L: Lisp): Gen { const out: Val[] = []; for (const x of toArray(a[1])) if (truthy(yield* L.apply(a[0], [x])) === keep) out.push(x); return list(...out); };
  L.defg("VL-REMOVE-IF", filt(false)); L.defg("VL-REMOVE-IF-NOT", filt(true));
  L.defg("VL-MEMBER-IF", function* (a, L) { let c = a[1]; while (c instanceof Cons) { if (truthy(yield* L.apply(a[0], [c.car]))) return c; c = c.cdr; } return null; });
  L.defg("VL-MEMBER-IF-NOT", function* (a, L) { let c = a[1]; while (c instanceof Cons) { if (!truthy(yield* L.apply(a[0], [c.car]))) return c; c = c.cdr; } return null; });
  L.defg("VL-SOME", function* (a, L) { const ls = a.slice(1).map(toArray); const n = Math.min(...ls.map((l) => l.length)); for (let i = 0; i < n; i++) { const r = yield* L.apply(a[0], ls.map((l) => l[i])); if (truthy(r)) return r; } return null; });
  L.defg("VL-EVERY", function* (a, L) { const ls = a.slice(1).map(toArray); const n = Math.min(...ls.map((l) => l.length)); for (let i = 0; i < n; i++) if (!truthy(yield* L.apply(a[0], ls.map((l) => l[i])))) return null; return T; });
  L.defg("VL-SORT", function* (a, L) {
    // Merge sort so the comparison can be a LISP function (which may itself wait).
    const xs = toArray(a[0]); const f = a[1];
    const ms = function* (v: Val[]): Generator<Promise<unknown>, Val[], unknown> {
      if (v.length < 2) return v; const m = v.length >> 1; const l = yield* ms(v.slice(0, m)), r = yield* ms(v.slice(m)); const o: Val[] = [];
      while (l.length && r.length) o.push(truthy(yield* L.apply(f, [r[0], l[0]])) ? r.shift()! : l.shift()!);
      return o.concat(l, r);
    };
    return list(...(yield* ms(xs)));
  });
  L.defg("VL-SORT-I", function* (a, L) {
    const xs = toArray(a[0]).map((v, i) => [v, i] as const); const f = a[1]; const out: [Val, number][] = [];
    for (const x of xs) { let k = out.length; while (k > 0 && truthy(yield* L.apply(f, [x[0], out[k - 1][0]]))) k--; out.splice(k, 0, [x[0], x[1]]); }
    return list(...out.map((x) => new Int(x[1])));
  });
  L.defg("EVAL", function* (a, L) { return yield* L.eval(a[0]); });
  L.defg("VL-CATCH-ALL-APPLY", function* (a, L) {
    const depth = L.depth;
    try { return yield* L.apply(a[0], toArray(a[1])); }
    catch (e) { if (e instanceof LispError && !e.quiet) { L.depth = depth; return new CatchErr(e.message); } throw e; }
  });
  L.def("VL-CATCH-ALL-ERROR-P", (a) => bool(a[0] instanceof CatchErr));
  L.def("VL-CATCH-ALL-ERROR-MESSAGE", (a) => (a[0] instanceof CatchErr ? a[0].msg : null));

  // ----- symbols
  L.def("SET", (a) => { if (!(a[0] instanceof Sym)) throw new LispError(`bad argument type: symbolp ${show(a[0])}`); a[0].value = a[1]; a[0].bound = true; return a[1]; });
  L.def("BOUNDP", (a) => bool(a[0] instanceof Sym && a[0].value !== null));
  L.def("ATOMS-FAMILY", (a) => list(...[...L.syms.values()].filter((s) => s.value !== null).map((s) => (num(a[0]) === 1 ? s.name : s))));
  L.def("VL-SYMBOLP", (a) => bool(a[0] instanceof Sym));
  L.def("VL-SYMBOL-NAME", (a) => (a[0] instanceof Sym ? a[0].name : null));
  L.def("VL-SYMBOL-VALUE", (a) => (a[0] instanceof Sym ? a[0].value : null));
  L.def("READ", (a) => { const f = L.read(str(a[0])); return f[0] ?? null; });
  L.def("VL-LOAD-COM", () => null); L.def("VL-LOAD-ALL", () => null);
  L.def("VL-BB-REF", (a) => (a[0] instanceof Sym ? a[0].value : null)); L.def("VL-BB-SET", (a) => { if (a[0] instanceof Sym) { a[0].value = a[1]; } return a[1]; });
  L.def("VL-DOC-SET", (a) => { if (a[0] instanceof Sym) { a[0].value = a[1]; } return a[1]; }); L.def("VL-DOC-REF", (a) => (a[0] instanceof Sym ? a[0].value : null));
  L.def("VL-PROPAGATE", () => null);
  L.def("VL-EXIT-WITH-VALUE", (a) => { throw new LispError(String(show(a[0], true)), true); });
  L.def("VL-EXIT-WITH-ERROR", (a) => { throw new LispError(str(a[0])); });
  L.def("EXIT", () => { throw new LispError("quit / exit abort", true); }); L.def("QUIT", () => { throw new LispError("quit / exit abort", true); });

  // ----- strings
  const cap = (s: string) => { if (s.length > L.limits.maxString) throw new LispError("string too long"); return s; };
  L.def("STRCAT", (a) => cap(a.map(str).join("")));
  L.def("STRLEN", (a) => new Int(a.map(str).join("").length));
  L.def("SUBSTR", (a) => { const s = str(a[0]); const st = num(a[1]) - 1; return a[2] === undefined || a[2] === null ? s.slice(st) : s.substr(st, num(a[2])); });
  L.def("STRCASE", (a) => (a[1] ? str(a[0]).toLowerCase() : str(a[0]).toUpperCase()));
  L.def("ATOI", (a) => new Int(parseInt(str(a[0]), 10) || 0));
  L.def("ATOF", (a) => parseFloat(str(a[0])) || 0);
  L.def("ITOA", (a) => String(num(a[0])));
  L.def("CHR", (a) => String.fromCharCode(num(a[0])));
  L.def("ASCII", (a) => new Int(str(a[0]).charCodeAt(0) || 0));
  L.def("RTOS", (a) => rtos(num(a[0]), a[1] != null ? num(a[1]) : num(L.get("LUNITS") ?? new Int(2)), a[2] != null ? num(a[2]) : num(L.get("LUPREC") ?? new Int(4))));
  L.def("DISTOF", (a) => { const s = str(a[0]).trim(); const ftin = s.match(/^(-?\d+(?:\.\d+)?)'\s*-?\s*(\d+(?:\.\d+)?)?"?$/); if (ftin) return parseFloat(ftin[1]) * 12 + (parseFloat(ftin[2] ?? "0") || 0); const fr = s.match(/^(-?\d+)?\s*(\d+)\/(\d+)$/); if (fr) return (parseFloat(fr[1] ?? "0") || 0) + (fr[1]?.startsWith("-") ? -1 : 1) * (Number(fr[2]) / Number(fr[3])); const v = Number(s); return s && !isNaN(v) ? v : null; });
  L.def("ANGTOS", (a) => angtos(num(a[0]), a[1] != null ? num(a[1]) : 0, a[2] != null ? num(a[2]) : 4));
  L.def("ANGTOF", (a) => { const s = str(a[0]).trim(); const mode = a[1] != null ? num(a[1]) : 0; const dms = s.match(/^(-?\d+(?:\.\d+)?)d(?:(\d+(?:\.\d+)?)')?(?:(\d+(?:\.\d+)?)")?$/); let d: number;
    if (dms) d = parseFloat(dms[1]) + (parseFloat(dms[2] ?? "0") || 0) / 60 + (parseFloat(dms[3] ?? "0") || 0) / 3600; else { const v = parseFloat(s); if (isNaN(v)) return null; d = mode === 2 ? (v * 360) / 400 : mode === 3 ? (v * 180) / Math.PI : v; }
    return (((d % 360) + 360) % 360) * Math.PI / 180; });
  L.def("WCMATCH", (a) => bool(wcmatch(str(a[0]), str(a[1]))));
  L.def("VL-STRING-SEARCH", (a) => { const i = str(a[1]).indexOf(str(a[0]), a[2] != null ? num(a[2]) : 0); return i < 0 ? null : new Int(i); });
  L.def("VL-STRING-POSITION", (a) => { const s = str(a[1]); const ch = String.fromCharCode(num(a[0])); const i = a[3] ? s.lastIndexOf(ch, a[2] != null ? num(a[2]) : undefined) : s.indexOf(ch, a[2] != null ? num(a[2]) : 0); return i < 0 ? null : new Int(i); });
  L.def("VL-STRING-SUBST", (a) => { const s = str(a[2]), pat = str(a[1]); const i = s.indexOf(pat, a[3] != null ? num(a[3]) : 0); return i < 0 ? s : s.slice(0, i) + str(a[0]) + s.slice(i + pat.length); });
  L.def("VL-STRING-TRANSLATE", (a) => { const from = str(a[0]), to = str(a[1]); return [...str(a[2])].map((c) => { const i = from.indexOf(c); return i < 0 ? c : to[Math.min(i, to.length - 1)] ?? c; }).join(""); });
  const trimSet = (set: string) => new RegExp(`[${set.replace(/[\\\]^-]/g, "\\$&")}]`);
  L.def("VL-STRING-TRIM", (a) => { const re = trimSet(str(a[0])); let s = str(a[1]); while (s && re.test(s[0])) s = s.slice(1); while (s && re.test(s[s.length - 1])) s = s.slice(0, -1); return s; });
  L.def("VL-STRING-LEFT-TRIM", (a) => { const re = trimSet(str(a[0])); let s = str(a[1]); while (s && re.test(s[0])) s = s.slice(1); return s; });
  L.def("VL-STRING-RIGHT-TRIM", (a) => { const re = trimSet(str(a[0])); let s = str(a[1]); while (s && re.test(s[s.length - 1])) s = s.slice(0, -1); return s; });
  L.def("VL-STRING->LIST", (a) => list(...[...str(a[0])].map((c) => new Int(c.charCodeAt(0)))));
  L.def("VL-LIST->STRING", (a) => cap(toArray(a[0]).map((c) => String.fromCharCode(num(c))).join("")));
  L.def("VL-STRING-ELT", (a) => new Int(str(a[0]).charCodeAt(num(a[1]))));
  L.def("VL-STRING-MISMATCH", (a) => { const x = str(a[0]), y = str(a[1]); let i = 0; while (i < x.length && i < y.length && (a[4] ? x[i].toLowerCase() === y[i].toLowerCase() : x[i] === y[i])) i++; return new Int(i); });
  L.def("VL-PRINC-TO-STRING", (a) => show(a[0], true)); L.def("VL-PRIN1-TO-STRING", (a) => show(a[0]));
  L.def("VL-STRINGP", (a) => bool(typeof a[0] === "string"));
  L.def("SNVALID", (a) => bool(/^[^<>/\\":;?*|,=`]+$/.test(str(a[0]))));

  // ----- output
  L.def("PRINC", (a) => { if (a[1] instanceof LFile) fileWrite(a[1], show(a[0] ?? null, true)); else if (a.length) L.io.out(show(a[0], true)); return a.length ? a[0] : ""; });
  L.def("PRIN1", (a) => { if (a[1] instanceof LFile) fileWrite(a[1], show(a[0] ?? null)); else if (a.length) L.io.out(show(a[0])); return a.length ? a[0] : ""; });
  L.def("PRINT", (a) => { const t = "\n" + show(a[0] ?? null) + " "; if (a[1] instanceof LFile) fileWrite(a[1], t); else L.io.out(t); return a[0] ?? null; });
  L.def("PROMPT", (a) => { L.io.out(str(a[0])); return null; });
  L.def("TERPRI", () => { L.io.out("\n"); return null; });

  // ----- files (in memory only)
  const fileWrite = (f: LFile, text: string) => {
    if (!f.open || f.mode === "r") throw new LispError("file not open for writing");
    const parts = text.split("\n"); if (!f.lines.length) f.lines.push("");
    f.lines[f.lines.length - 1] += parts[0]; for (const p of parts.slice(1)) f.lines.push(p);
  };
  const fkey = (n: string) => n.replace(/\\/g, "/").split("/").pop()!.toLowerCase();
  L.def("OPEN", (a) => {
    const name = str(a[0]), mode = str(a[1]).toLowerCase()[0] as "r" | "w" | "a"; const k = fkey(name);
    if (mode === "r") { const t = L.files.get(k); return t === undefined ? null : new LFile(k, "r", t.split(/\r?\n/)); }
    if (mode !== "w" && mode !== "a") throw new LispError(`bad mode for OPEN: ${mode}`);
    const lines = mode === "a" && L.files.has(k) ? L.files.get(k)!.split("\n") : [""];
    if (mode === "a" && lines[lines.length - 1] !== "") lines.push("");
    return new LFile(k, mode, lines);
  });
  L.def("CLOSE", (a) => { const f = a[0]; if (!(f instanceof LFile)) throw new LispError("bad argument type: filep"); if (f.open && f.mode !== "r") { const t = f.lines.join("\n"); if (t.length > L.limits.maxString) throw new LispError("file too large"); L.files.set(f.name, t); } f.open = false; return null; });
  L.def("READ-LINE", (a) => { const f = a[0]; if (!(f instanceof LFile) || !f.open || f.mode !== "r") throw new LispError("bad argument type: filep"); if (f.pos >= f.lines.length || (f.pos === f.lines.length - 1 && f.lines[f.pos] === "")) return null; return f.lines[f.pos++]; });
  L.def("WRITE-LINE", (a) => { if (a[1] instanceof LFile) fileWrite(a[1], str(a[0]) + "\n"); else L.io.out(str(a[0]) + "\n"); return a[0]; });
  L.def("WRITE-CHAR", (a) => { const c = String.fromCharCode(num(a[0])); if (a[1] instanceof LFile) fileWrite(a[1], c); else L.io.out(c); return a[0]; });
  L.def("READ-CHAR", (a) => { const f = a[0]; if (!(f instanceof LFile)) return null; const line = f.lines[f.pos]; if (line === undefined) return null; if (!line.length) { f.pos++; return f.pos > f.lines.length - 1 ? null : new Int(10); } f.lines[f.pos] = line.slice(1); return new Int(line.charCodeAt(0)); });
  L.def("FINDFILE", (a) => (L.files.has(fkey(str(a[0]))) ? fkey(str(a[0])) : null));
  L.def("VL-FILE-DELETE", (a) => bool(L.files.delete(fkey(str(a[0])))));
  L.def("VL-DIRECTORY-FILES", () => list(...L.files.keys()));
  L.def("VL-FILENAME-BASE", (a) => fkey(str(a[0])).replace(/\.[^.]*$/, ""));
  L.def("VL-FILENAME-EXTENSION", (a) => { const m = str(a[0]).match(/\.[^./\\]*$/); return m ? m[0] : null; });
  L.def("VL-FILENAME-DIRECTORY", (a) => str(a[0]).replace(/[^/\\]*$/, ""));
  L.defg("LOAD", function* (a, L) {
    const name = str(a[0]); let k = fkey(name); if (!L.files.has(k) && L.files.has(k + ".lsp")) k += ".lsp";
    const src = L.files.get(k);
    if (src === undefined) { if (a.length > 1) return a[1]; throw new LispError(`LOAD failed: "${name}" (load it first with APPLOAD)`); }
    let r: Val = null; for (const f of L.read(src)) r = yield* L.eval(f); return r;
  });
  L.def("GETENV", () => null); L.def("SETENV", (a) => a[1] ?? null);
  L.def("STARTAPP", () => null); L.def("ARX", () => null); L.def("ARXLOAD", () => null);
  L.def("GC", () => null); L.def("MEM", () => null); L.def("VER", () => "Linea LISP 1.0");
}
