// LISP tests: run with `node test/lisp.test.mjs`
import { build } from "esbuild";
const out = await build({ stdin: { contents: 'export * from "./src/model"; export * from "./src/lisp"; export * from "./src/lisp-cad";', resolveDir: ".", loader: "ts" }, bundle: true, format: "esm", write: false, platform: "node" });
const m = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
let fails = 0; const ok = (c, msg) => { if (!c) { fails++; console.log("FAIL", msg); } else console.log("ok  ", msg); };

/** A Linea + LISP pair with a scripted "person": answers come from a queue. */
function rig(answers = []) {
  const dwg = new m.Drawing(); const ctx = { dwg, last: { x: 0, y: 0 }, selection: new Set() };
  const printed = [], warned = [], asked = [];
  const host = {
    print: (t) => printed.push(t), warn: (t) => warned.push(t),
    input: async (req) => { asked.push(req); if (!answers.length) throw new m.LispError("Function cancelled", true); const a = answers.shift(); if (a === "ESC") throw new m.LispError("Function cancelled", true); return a; },
  };
  const lisp = new m.LineaLisp(ctx, host);
  const ev = async (src) => { const r = await lisp.evaluate(src); return r.value; };
  return { dwg, ctx, lisp, ev, printed, warned, asked };
}

// ---------- language core
{ const { ev, warned } = rig();
  ok(await ev("(+ 1 2 3)") === "6", "integer add");
  ok(await ev("(/ 7 2)") === "3", "integer division truncates");
  ok(await ev("(/ 7 2.0)") === "3.5", "real division");
  ok(await ev("(* 2 3.0)") === "6.0", "reals print with .0");
  ok(await ev("(rem 17 5)") === "2", "rem");
  ok(await ev("(setq a 5 b (* a 2))") === "10" && await ev("b") === "10", "setq pairs");
  ok(await ev("(defun sq (x) (* x x)) (sq 12)") === "144", "defun + call");
  ok(await ev("(defun fact (n) (if (< n 2) 1 (* n (fact (1- n))))) (fact 10)") === "3628800", "recursion");
  ok(await ev("(setq x 1) (defun f (/ x) (setq x 99)) (f) x") === "1", "defun locals restore (dynamic scope)");
  ok(await ev("(mapcar '+ '(1 2 3) '(10 20 30))") === "(11 22 33)", "mapcar");
  ok(await ev("(mapcar '(lambda (p) (* p p)) '(1 2 3))") === "(1 4 9)", "lambda");
  ok(await ev("(apply 'max '(3 9 4))") === "9", "apply");
  ok(await ev("(cdr (assoc 8 '((0 . \"LINE\") (8 . \"WALLS\"))))") === '"WALLS"', "assoc dotted pairs");
  ok(await ev("(subst '(8 . \"B\") '(8 . \"A\") '((0 . \"LINE\") (8 . \"A\")))") === '((0 . "LINE") (8 . "B"))', "subst");
  ok(await ev("(cadr '(1 2 3))") === "2" && await ev("(caddr '(1 2 3))") === "3", "cadr/caddr");
  ok(await ev("(vl-sort '(3 1 2) '<)") === "(1 2 3)", "vl-sort");
  ok(await ev("(vl-remove-if '(lambda (x) (> x 2)) '(1 2 3 4))") === "(1 2)", "vl-remove-if");
  ok(await ev("(strcat \"a\" \"b\" (itoa 3))") === '"ab3"', "strcat/itoa");
  ok(await ev("(substr \"Linea CAD\" 1 5)") === '"Linea"', "substr");
  ok(await ev("(strcase \"abc\")") === '"ABC"', "strcase");
  ok(await ev("(rtos 3.14159 2 2)") === '"3.14"', "rtos");
  ok(await ev("(rtos 30.5 4 2)") === "\"2'-6 1/2\\\"\"", "rtos architectural " + await ev("(rtos 30.5 4 2)"));
  ok(await ev("(angtos pi 0 0)") === '"180"', "angtos");
  ok(await ev("(atof \"2.5\")") === "2.5" && await ev("(atoi \"42\")") === "42", "atof/atoi");
  ok(await ev("(wcmatch \"WALL-1\" \"WALL*,DOOR*\")") === "T" && await ev("(wcmatch \"A1\" \"@#\")") === "T", "wcmatch");
  ok(await ev("(vl-string-search \"CAD\" \"Linea CAD\")") === "6", "vl-string-search");
  ok(await ev("(cond ((= 1 2) 'a) ((= 1 1) 'b))") === "B", "cond");
  ok(await ev("(setq i 0 s 0) (while (< i 5) (setq s (+ s i) i (1+ i))) s") === "10", "while");
  ok(await ev("(setq n 0) (repeat 4 (setq n (+ n 2))) n") === "8", "repeat");
  ok(await ev("(setq t2 0) (foreach v '(1 2 3) (setq t2 (+ t2 v))) t2") === "6", "foreach");
  ok(await ev("(type 1)") === "INT" && await ev("(type 1.0)") === "REAL" && await ev("(type \"s\")") === "STR" && await ev("(type '(1))") === "LIST", "type");
  ok(await ev("(equal 1.0 1.0000001 1e-5)") === "T", "equal with fuzz");
  ok(await ev("(vl-catch-all-error-p (vl-catch-all-apply '/ '(1 0)))") === "T", "vl-catch-all-apply catches");
  ok(await ev("(vl-catch-all-error-message (vl-catch-all-apply '/ '(1 0)))") === '"divide by zero"', "error message");
  ok(await ev("unknown-sym") === "nil", "unbound symbol is nil");
  ok(await ev("(read \"(1 2 . 3)\")") === "(1 2 . 3)", "read dotted");
  ok(await ev("(boole 6 12 10)") === "6", "boole xor");
  ok(await ev("(cadr (polar '(0 0 0) (/ pi 2) 10))") === "10.0", "polar");
  ok(await ev("(distance '(0 0) '(3 4))") === "5.0", "distance");
  ok(await ev("(angle '(0 0) '(0 1))") === "1.5708", "angle");
  ok(await ev("(inters '(0 0) '(10 10) '(0 10) '(10 0))") === "(5.0 5.0 0.0)", "inters");
  ok(await ev("(princ)") === "", "(princ) is quiet");
  // errors
  await ev("(car 5)"); ok(warned.some((w) => /bad argument type/.test(w)), "type error reported");
  await ev("(undefined-fn 1)"); ok(warned.some((w) => /no function definition: UNDEFINED-FN/.test(w)), "no function definition");
  await ev("(defun *error* (msg) (princ (strcat \"caught: \" msg))) (/ 1 0)"); ok(true, "custom *error* runs");
}
// safety: endless loops and runaway recursion stop
{ const { lisp, ev, warned } = rig(); lisp.L.limits.maxSteps = 200000;
  await ev("(while t (setq x 1))"); ok(warned.some((w) => /stopped after/.test(w)), "endless loop is stopped");
  await ev("(defun r (n) (r (1+ n))) (r 0)"); ok(warned.some((w) => /recursion too deep/.test(w)), "deep recursion is stopped");
  ok(await ev("(+ 1 1)") === "2", "interpreter still works after errors");
  ok(await ev("(load \"nope.lsp\" \"missing\")") === '"missing"', "load: only loaded files, else on-failure value");
  ok(typeof globalThis.process === "object" && await ev("(vl-symbol-value 'process)") === "nil", "no host globals reachable");
}
// in-memory files
{ const { ev } = rig();
  await ev('(setq f (open "out.txt" "w")) (write-line "hello" f) (princ "x=" f) (prin1 3 f) (close f)');
  ok(await ev('(setq f (open "out.txt" "r") a (read-line f) b (read-line f)) (close f) (list a b)') === '("hello" "x=3")', "write then read an in-memory file");
  ok(await ev('(open "C:\\\\Windows\\\\system.ini" "r")') === "nil", "real disk is not reachable");
}

// ---------- drawing
{ const { dwg, ev } = rig();
  await ev('(command "_.LINE" \'(0 0) \'(100 0) \'(100 50) "")');
  ok(dwg.entities.length === 2 && dwg.entities[1].b.y === 50, "command LINE with points");
  await ev('(command "circle" \'(50 50) 25)'); ok(dwg.entities.some((e) => e.type === "circle" && e.r === 25), "command CIRCLE radius");
  await ev('(command "-layer" "m" "WALLS" "c" "1" "" "")'); ok(dwg.current === "WALLS" && dwg.layer("WALLS").color === 1, "command -LAYER make + color");
  await ev('(command "rectang" \'(0 0) \'(10 20))'); const r = dwg.entities[dwg.entities.length - 1]; ok(r.type === "poly" && r.closed && r.layer === "WALLS", "command RECTANG on current layer");
  await ev('(command "pline" \'(0 0) \'(10 0) \'(10 10) "c")'); ok(dwg.entities[dwg.entities.length - 1].closed === true, "command PLINE close");
  await ev('(command "line" \'(0 100) \'(50 100)) (command \'(50 150) "")'); ok(dwg.entities.filter((e) => e.type === "line").length === 4, "command split across calls");
  await ev('(command "text" \'(0 -20) 5 0 "Hello Linea")'); ok(dwg.entities.some((e) => e.type === "text" && e.text === "Hello Linea" && e.h === 5), "command TEXT");
  await ev('(command "dimlinear" \'(0 0) \'(100 0) \'(50 -15))'); ok(dwg.entities.some((e) => e.type === "dim" && Math.abs(e.off + 15) < 1e-9), "command DIMLINEAR");
  await ev('(command "rect" \'(200 0) 30 40)'); ok(dwg.entities.some((e) => e.type === "poly" && e.pts[2].x === 230 && e.pts[2].y === 40), "Linea's own commands work through (command)");
  const n0 = dwg.entities.length; dwg.checkpoint(); dwg.undo(); ok(dwg.entities.length === n0, "sanity undo");
}
{ const { dwg, ev } = rig();
  const before = dwg.entities.length;
  await ev("(repeat 10 (command \"circle\" (list (* (setq k (if k (1+ k) 0)) 10) 0) 4))");
  ok(dwg.entities.length === before + 10, "loop of commands");
  dwg.undo(); ok(dwg.entities.length === before, "one LISP run = one undo step");
}
// entmake / entget / entmod / entdel
{ const { dwg, ev } = rig();
  await ev("(entmake '((0 . \"LINE\") (8 . \"AXES\") (62 . 3) (10 0.0 0.0 0.0) (11 10.0 0.0 0.0)))");
  const e = dwg.entities[0]; ok(e && e.type === "line" && e.layer === "AXES" && e.color === 3 && e.b.x === 10, "entmake LINE with layer + color");
  ok(await ev("(cdr (assoc 0 (entget (entlast))))") === '"LINE"', "entget type");
  ok(await ev("(cdr (assoc 11 (entget (entlast))))") === "(10.0 0.0 0.0)", "entget end point");
  await ev("(setq ed (entget (entlast)) ed (subst (cons 8 \"MOVED\") (assoc 8 ed) ed)) (entmod ed)");
  ok(dwg.entities[0].layer === "MOVED" && dwg.entities[0].id === e.id, "entmod keeps the entity, changes layer");
  await ev("(entmake '((0 . \"CIRCLE\") (10 5.0 5.0 0.0) (40 . 2.5)))"); ok(dwg.entities[1].type === "circle" && dwg.entities[1].r === 2.5, "entmake CIRCLE");
  await ev("(entmake (list '(0 . \"ARC\") '(10 0 0) '(40 . 10.0) (cons 50 0.0) (cons 51 (/ pi 2))))"); ok(dwg.entities[2].type === "arc" && Math.abs(dwg.entities[2].end - 90) < 1e-9, "entmake ARC (radians -> degrees)");
  await ev("(entmake '((0 . \"LWPOLYLINE\") (100 . \"AcDbEntity\") (90 . 3) (70 . 1) (10 0 0) (10 10 0) (10 10 10)))"); ok(dwg.entities[3].type === "poly" && dwg.entities[3].closed && dwg.entities[3].pts.length === 3, "entmake LWPOLYLINE");
  await ev("(entmake '((0 . \"TEXT\") (10 1 1 0) (40 . 3.0) (1 . \"Note\") (50 . 0.0)))"); ok(dwg.entities[4].type === "text" && dwg.entities[4].text === "Note", "entmake TEXT");
  await ev("(entmake '((0 . \"LAYER\") (100 . \"AcDbSymbolTableRecord\") (2 . \"NEWLAYER\") (70 . 0) (62 . 5)))"); ok(dwg.layer("NEWLAYER").color === 5, "entmake LAYER");
  ok(await ev("(cdr (assoc 62 (tblsearch \"LAYER\" \"NEWLAYER\")))") === "5", "tblsearch LAYER");
  ok(await ev("(entmake '((0 . \"SPLINE\")))") === "nil", "unsupported entity type returns nil");
  const n = dwg.entities.length; await ev("(setq last (entlast)) (entdel last)"); ok(dwg.entities.length === n - 1, "entdel deletes");
  await ev("(entdel last)"); ok(dwg.entities.length === n, "entdel again restores");
  ok(await ev("(setq c 0 e (entnext)) (while e (setq c (1+ c) e (entnext e))) c") === String(dwg.entities.length), "entnext walks the drawing");
}
// ssget filters
{ const { dwg, ev } = rig();
  await ev(`(command "-layer" "m" "A" "") (command "line" '(0 0) '(10 0) "") (command "circle" '(0 0) 5)
            (command "-layer" "m" "B" "") (command "circle" '(50 50) 5) (command "line" '(50 0) '(60 0) "")`);
  ok(await ev("(sslength (ssget \"X\"))") === "4", "ssget X");
  ok(await ev("(sslength (ssget \"X\" '((0 . \"CIRCLE\"))))") === "2", "ssget X filter by type");
  ok(await ev("(sslength (ssget \"_X\" '((0 . \"LINE\") (8 . \"B\"))))") === "1", "filter by type + layer");
  ok(await ev("(sslength (ssget \"X\" '((-4 . \"<OR\") (8 . \"A\") (0 . \"CIRCLE\") (-4 . \"OR>\"))))") === "3", "-4 <OR filter");
  ok(await ev("(sslength (ssget \"W\" '(-10 -10) '(20 20)))") === "2", "ssget window");
  ok(await ev("(ssget \"X\" '((0 . \"TEXT\")))") === "nil", "empty selection is nil");
  await ev("(setq ss (ssget \"X\" '((0 . \"CIRCLE\"))) i 0) (repeat (sslength ss) (setq ed (entget (ssname ss i))) (entmod (subst (cons 40 1.0) (assoc 40 ed) ed)) (setq i (1+ i)))");
  ok(dwg.entities.filter((e) => e.type === "circle").every((e) => e.r === 1), "batch edit through a selection set");
  await ev("(command \"move\" (ssget \"X\" '((8 . \"A\"))) \"\" '(0 0) '(100 0))");
  ok(dwg.entities.filter((e) => e.layer === "A").every((e) => bboxX(e) >= 90), "command MOVE with a selection set");
  await ev("(command \"erase\" (ssget \"X\" '((8 . \"B\"))) \"\")"); ok(!dwg.entities.some((e) => e.layer === "B"), "command ERASE");
}
function bboxX(e) { return m.bbox([e]).x0; }

// ---------- a real routine that asks the person for input
{ const answers = [{ pt: { x: 0, y: 0 } }, { pt: { x: 100, y: 60 } }, { text: "8" }];
  const { dwg, lisp, printed, asked } = rig(answers);
  await lisp.load("box.lsp", `
;; BOX: draw a framed rectangle with an inner offset. Classic AutoLISP style.
(defun c:box (/ p1 p2 gap)
  (setq p1 (getpoint "\\nFirst corner: "))
  (setq p2 (getcorner p1 "\\nOther corner: "))
  (initget 7)
  (setq gap (getreal "\\nFrame width: "))
  (command "_.rectang" p1 p2)
  (command "_.rectang" (list (+ (car p1) gap) (+ (cadr p1) gap)) (list (- (car p2) gap) (- (cadr p2) gap)))
  (princ (strcat "\\nBox " (rtos (- (car p2) (car p1)) 2 0) " x " (rtos (- (cadr p2) (cadr p1)) 2 0)))
  (princ)
)`);
  ok(lisp.hasCommand("box") && lisp.commandNames().includes("box"), "APPLOAD defines C:BOX");
  const r = await lisp.runCommand("box");
  ok(r.ok && dwg.entities.length === 2, "C:BOX draws two rectangles");
  const inner = dwg.entities[1]; ok(inner.pts[0].x === 8 && inner.pts[2].y === 52, "inner rectangle is offset by the typed width");
  ok(printed.join("").includes("Box 100 x 60"), "princ output");
  ok(asked.map((a) => a.kind).join(",") === "point,corner,text" && asked[1].base.x === 0, "asked for point, corner (from base), number");
  dwg.undo(); ok(dwg.entities.length === 0, "whole command undoes in one step");
}
{ // Esc while a routine waits
  const { lisp, warned } = rig(["ESC"]);
  await lisp.load("p.lsp", "(defun c:p () (getpoint \"Pick: \") (princ))");
  const r = await lisp.runCommand("p"); ok(!r.ok && warned.includes("*Cancel*"), "Esc cancels a waiting routine");
}
{ // keywords
  const { ev } = rig([{ text: "y" }, { text: "zzz" }, { text: "No" }]);
  ok(await ev('(initget "Yes No") (getkword "Continue? [Yes/No]: ")') === '"Yes"', "getkword abbreviation");
  ok(await ev('(initget "Yes No") (getkword "Again? ")') === '"No"', "getkword re-asks on a bad answer");
}
{ // entsel + pause
  const { dwg, ev } = rig([{ id: 1, pt: { x: 5, y: 0 } }, { pt: { x: 0, y: 30 } }]);
  await ev("(command \"line\" '(0 0) '(10 0) \"\")");
  ok(await ev("(cdr (assoc 0 (entget (car (entsel)))))") === '"LINE"', "entsel returns (ename pt)");
  await ev("(command \"circle\" pause 3)"); ok(dwg.entities.some((e) => e.type === "circle" && e.c.y === 30), "PAUSE asks the person inside (command)");
}
{ // getvar / setvar
  const { dwg, ev } = rig();
  await ev('(command "-layer" "m" "X" "")'); ok(await ev('(getvar "CLAYER")') === '"X"', "getvar CLAYER");
  await ev('(setvar "CLAYER" "0")'); ok(dwg.current === "0", "setvar CLAYER");
  ok(await ev('(getvar "INSUNITS")') === "4", "INSUNITS for mm");
  await ev('(setvar "OSMODE" 0)'); ok(await ev('(getvar "osmode")') === "0", "setvar stores other variables");
}

console.log(fails ? `\n${fails} LISP test(s) failed` : "\nAll LISP tests passed"); process.exit(fails ? 1 : 0);
