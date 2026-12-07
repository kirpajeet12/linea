#!/usr/bin/env node

// src/bridge.ts
import http from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

// src/hatch.ts
var PATTERNS = {
  SOLID: [],
  ANSI31: [{ a: 45, s: 3.175 }],
  ANSI32: [{ a: 45, s: 9.525 }, { a: 45, s: 9.525, off: 2.38 }],
  ANSI37: [{ a: 45, s: 3.175 }, { a: 135, s: 3.175 }],
  LINE: [{ a: 0, s: 3.175 }],
  NET: [{ a: 0, s: 3.175 }, { a: 90, s: 3.175 }],
  CROSS: [{ a: 0, s: 6.35 }, { a: 90, s: 6.35 }],
  DIAG: [{ a: 45, s: 6.35 }]
};
var patternNames = Object.keys(PATTERNS);

// src/linetype.ts
var STD = [
  ["DASHED", "Dashed __ __ __ __ __ __ __ __", [0.5, -0.25]],
  ["DASHED2", "Dashed (.5x) _ _ _ _ _ _ _ _ _", [0.25, -0.125]],
  ["DASHEDX2", "Dashed (2x) ____  ____  ____", [1, -0.5]],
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
  ["FENCELINE", "Fenceline (simple) --0--0--0--", [0.25, -0.1, 0, -0.1, 0.25]]
];
var STANDARD_LINETYPES = STD.map(([n]) => n);

// src/commands.ts
var HELP = `Commands (points: x,y  @dx,dy  @len<angle):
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

// src/bridge.ts
var PORT = Number(process.env.LINEA_PORT ?? 5179);
var HERE = dirname(fileURLToPath(import.meta.url));
var APP_DIR = resolve(process.env.LINEA_APP_DIR ?? HERE);
var URL_ = `http://127.0.0.1:${PORT}/`;
var log = (...a) => console.error("[linea-bridge]", ...a);
var MAX_BODY = 64 * 1024 * 1024;
var HOSTS = /* @__PURE__ */ new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
function readBody(req, res, done) {
  let body = "", size = 0, over = false;
  req.on("data", (c) => {
    if (over) return;
    size += c.length;
    if (size > MAX_BODY) {
      over = true;
      res.writeHead(413).end("too large");
      req.destroy();
      return;
    }
    body += c;
  });
  req.on("end", () => {
    if (!over) done(body);
  });
}
var queue = [];
var waiting = /* @__PURE__ */ new Map();
var pollers = [];
var lastSeen = 0;
var nextJob = 1;
function dispatch() {
  while (queue.length && pollers.length) {
    const res = pollers.shift();
    const job = queue.shift();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(job));
  }
}
async function send(kind, payload, timeoutMs = 3e4) {
  if (Date.now() - lastSeen > 4e3) {
    openBrowser();
    await waitFor(() => Date.now() - lastSeen < 4e3, 15e3);
  }
  if (Date.now() - lastSeen > 4e3) throw new Error(`Linea isn't open. Open ${URL_} in a browser and try again.`);
  const job = { id: nextJob++, kind, payload };
  queue.push(job);
  dispatch();
  return new Promise((res, rej) => {
    const t = setTimeout(() => {
      waiting.delete(job.id);
      rej(new Error("Linea did not answer in time"));
    }, timeoutMs);
    waiting.set(job.id, (r) => {
      clearTimeout(t);
      res(r);
    });
  });
}
var waitFor = (f, ms) => new Promise((res) => {
  const t0 = Date.now();
  const i = setInterval(() => {
    if (f() || Date.now() - t0 > ms) {
      clearInterval(i);
      res();
    }
  }, 200);
});
var opened = 0;
function openBrowser() {
  if (Date.now() - opened < 2e4 || process.env.LINEA_NO_OPEN) return;
  opened = Date.now();
  const cmd = process.platform === "darwin" ? ["open", URL_] : process.platform === "win32" ? ["cmd", "/c", "start", "", URL_] : ["xdg-open", URL_];
  try {
    spawn(cmd[0], cmd.slice(1), { stdio: "ignore", detached: true }).unref();
  } catch (e) {
    log("could not open browser", e);
  }
}
var TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };
http.createServer((req, res) => {
  const u = new URL(req.url ?? "/", URL_);
  if (!HOSTS.has(String(req.headers.host ?? "").toLowerCase())) {
    res.writeHead(421).end();
    return;
  }
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    res.writeHead(403).end();
    return;
  }
  if (u.pathname.startsWith("/api/") && req.headers["x-linea"] !== "1") {
    res.writeHead(403).end();
    return;
  }
  if (u.pathname === "/api/poll") {
    lastSeen = Date.now();
    pollers.push(res);
    const t = setTimeout(() => {
      pollers = pollers.filter((p) => p !== res);
      if (!res.writableEnded) {
        lastSeen = Date.now();
        res.writeHead(204).end();
      }
    }, 2500);
    res.on("close", () => {
      clearTimeout(t);
      pollers = pollers.filter((p) => p !== res);
    });
    dispatch();
    return;
  }
  if (u.pathname === "/api/status") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ app: "linea", connected: Date.now() - lastSeen < 4e3, url: URL_ }));
    return;
  }
  if (u.pathname === "/api/open" && req.method === "POST") {
    readBody(req, res, async (body) => {
      try {
        const a = JSON.parse(body);
        const name = String(a.name ?? "drawing.dxf");
        const r = a.dwg_b64 ? await send("open_dwg", { b64: a.dwg_b64, name }, 12e4) : await send("open_dxf", { text: String(a.dxf ?? ""), name });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, name, ...r }));
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }
  if (u.pathname === "/api/result" && req.method === "POST") {
    readBody(req, res, (body) => {
      try {
        const { id, result } = JSON.parse(body);
        waiting.get(id)?.(result);
        waiting.delete(id);
      } catch {
      }
      res.writeHead(200, {}).end("ok");
    });
    return;
  }
  let rel;
  try {
    rel = decodeURIComponent(u.pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  const file = resolve(join(APP_DIR, rel === "/" ? "index.html" : rel));
  if (!file.startsWith(APP_DIR + sep) || !existsSync(file) || !TYPES[extname(file)]) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, { "content-type": TYPES[extname(file)], "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" });
  res.end(readFileSync(file));
}).listen(PORT, "127.0.0.1", () => log(`Linea at ${URL_}`)).on("error", (e) => log("http error", e.message));
var TOOLS = [
  {
    name: "linea_draw",
    description: "Draw or edit in the open Linea drawing by running Linea commands (one per line). Call linea_command_reference first if unsure of the syntax. Units are real-world (default mm). Put objects on named layers with `layer NAME color` before drawing them.",
    inputSchema: { type: "object", properties: { commands: { type: "array", items: { type: "string" }, description: 'Linea commands, e.g. ["layer WALLS 7", "rect 0,0 6000 4000"]' }, zoom: { type: "boolean", description: "Zoom to fit afterwards (default true)" } }, required: ["commands"] }
  },
  { name: "linea_get_drawing", description: "Read the current drawing: units, layers, extents and entities (JSON).", inputSchema: { type: "object", properties: { limit: { type: "number", description: "Max entities to return (default 500)" } } } },
  { name: "linea_open_dxf", description: "Open a DXF file from disk in Linea (for example one made by DXF Drafter or AutoCAD).", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "linea_save_dxf", description: "Save the current Linea drawing to a DXF file on disk (R12, opens in AutoCAD, BricsCAD, LibreCAD, DraftSight).", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "linea_save_svg", description: "Save the current drawing as an SVG image on disk.", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  {
    name: "linea_save_pdf",
    description: "Plot the drawing to a vector PDF on disk with a title block. paper: A4|A3|A2|A1|A0|LETTER|TABLOID|ANSI-C|ANSI-D; scale: 'fit' or a number N for 1:N; orientation: auto|landscape|portrait. area: extents (whole drawing, default), display (what is on screen in Linea now) or window with corners [x0,y0,x1,y1]. layout: plot that paper space layout at 1:1 instead.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, area: { type: "string", enum: ["extents", "display", "window"] }, window: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4 }, layout: { type: "string" }, paper: { type: "string" }, scale: { type: ["string", "number"] }, orientation: { type: "string" }, title: { type: "string" } }, required: ["path"] }
  },
  { name: "linea_open_dwg", description: "Open a DWG file from disk in Linea (converted with LibreDWG inside Linea; needs internet the first time to load the reader).", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "linea_clear", description: "Start a new empty drawing (can be undone in Linea).", inputSchema: { type: "object", properties: {} } },
  {
    name: "linea_run_lisp",
    description: `Run AutoLISP code in the open Linea drawing (sandboxed interpreter: no disk or network). Good for loops, parametric or calculated geometry. Supports defun/setq/lists/math/strings, (command "LINE" '(0 0) '(100 0) ""), entmake/entget/entmod, ssget "X" with filters, tblsearch, getvar/setvar. Angles are radians. Defining (defun c:NAME ...) adds a command the person can type. Avoid getpoint/entsel unless the person is at the computer: they wait for a click. Returns printed output and the last value.`,
    inputSchema: { type: "object", properties: { code: { type: "string", description: 'AutoLISP source, e.g. (repeat 5 (command "circle" (list (* (setq i (1+ (if i i 0))) 20) 0) 5))' }, zoom: { type: "boolean", description: "Zoom to fit afterwards (default false)" } }, required: ["code"] }
  },
  { name: "linea_command_reference", description: "Get the Linea command language reference.", inputSchema: { type: "object", properties: {} } }
];
async function callTool(name, a) {
  switch (name) {
    case "linea_command_reference":
      return HELP;
    case "linea_run_lisp": {
      const r = await send("lisp", { code: String(a.code ?? ""), zoom: !!a.zoom }, 12e4);
      return `${r.ok ? "OK" : "Error"}${r.output ? `
Output:
${r.output}` : ""}${r.value ? `
Value: ${r.value}` : ""}
Drawing now has ${r.objects} objects.`;
    }
    case "linea_draw": {
      const cmds = Array.isArray(a.commands) ? a.commands : String(a.commands ?? "").split("\n");
      const r = await send("run", { commands: cmds, zoom: a.zoom });
      const bad = r.results.filter((x) => !x.ok);
      return `${r.results.length - bad.length}/${r.results.length} commands ran. Drawing now has ${r.objects} objects.` + (bad.length ? "\nErrors:\n" + bad.map((x) => `- ${x.line}: ${x.msg}`).join("\n") : "");
    }
    case "linea_get_drawing":
      return JSON.stringify(await send("get", { limit: a.limit ?? 500 }));
    case "linea_open_dxf": {
      const p = resolve(a.path);
      const r = await send("open_dxf", { text: readFileSync(p, "utf8"), name: p.split(/[\\/]/).pop() });
      return `Opened ${p}: ${r.objects} objects on ${r.layers} layers.`;
    }
    case "linea_save_dxf": {
      const p = resolve(a.path);
      const r = await send("export_dxf");
      writeFileSync(p, r.dxf);
      return `Saved ${p}`;
    }
    case "linea_save_svg": {
      const p = resolve(a.path);
      const r = await send("svg");
      writeFileSync(p, r.svg);
      return `Saved ${p}`;
    }
    case "linea_save_pdf": {
      const p = resolve(a.path);
      const args = [];
      if (a.layout) args.push("layout", String(a.layout));
      if (a.area === "window" && Array.isArray(a.window)) args.push("window", `${Number(a.window[0])},${Number(a.window[1])}`, `${Number(a.window[2])},${Number(a.window[3])}`);
      else if (a.area === "display" || a.area === "extents") args.push(a.area);
      if (a.paper) args.push(String(a.paper));
      if (a.scale !== void 0) args.push(a.scale === "fit" ? "fit" : `1:${a.scale}`);
      if (a.orientation) args.push(a.orientation);
      if (a.title) args.push(a.title);
      const r = await send("pdf", { args });
      writeFileSync(p, r.pdf, "latin1");
      return `Saved ${p}`;
    }
    case "linea_open_dwg": {
      const p = resolve(a.path);
      const r = await send("open_dwg", { b64: readFileSync(p).toString("base64"), name: p.split(/[\\/]/).pop() }, 9e4);
      if (!r.ok) throw new Error(r.error);
      return `Opened ${p}: ${r.objects} objects on ${r.layers} layers.`;
    }
    case "linea_clear":
      await send("clear");
      return "Started a new drawing.";
  }
  throw new Error(`Unknown tool ${name}`);
}
var reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
var fail = (id, code, message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
var buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) handle(line);
  }
});
process.stdin.on("end", () => process.exit(0));
async function handle(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (id === void 0) return;
  try {
    if (method === "initialize") return reply(id, {
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "linea", version: "0.1.0" },
      instructions: "Linea is a 2D CAD app. Use linea_draw with Linea commands to draw live in the user's open Linea window; linea_command_reference gives the syntax."
    });
    if (method === "ping") return reply(id, {});
    if (method === "tools/list") return reply(id, { tools: TOOLS });
    if (method === "tools/call") {
      try {
        return reply(id, { content: [{ type: "text", text: await callTool(params.name, params.arguments ?? {}) }] });
      } catch (e) {
        return reply(id, { content: [{ type: "text", text: e.message }], isError: true });
      }
    }
    fail(id, -32601, `Method not found: ${method}`);
  } catch (e) {
    fail(id, -32603, e.message);
  }
}
