// linea-bridge: a zero-dependency local MCP server (stdio) that lets Claude draw
// live in Linea. It also serves the Linea app at http://127.0.0.1:5179 and
// hands Claude's jobs to the open tab, which long-polls /api/poll.
//
//   claude mcp add linea -- node /path/to/linea-bridge.mjs
//
import http from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { HELP } from "./commands";

const PORT = Number(process.env.LINEA_PORT ?? 5179);
const HERE = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(process.env.LINEA_APP_DIR ?? HERE); // dist/ holds index.html, linea.js, styles.css
const URL_ = `http://127.0.0.1:${PORT}/`;
const log = (...a: unknown[]) => console.error("[linea-bridge]", ...a);
// Largest request body we accept (a big DWG sent as base64 by DXF Drafter's open_in_linea).
const MAX_BODY = 64 * 1024 * 1024;
// Hosts this server answers to. Anything else is a DNS-rebinding attempt by a web page.
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
function readBody(req: http.IncomingMessage, res: http.ServerResponse, done: (body: string) => void) {
  let body = "", size = 0, over = false;
  req.on("data", (c: Buffer) => {
    if (over) return; size += c.length;
    if (size > MAX_BODY) { over = true; res.writeHead(413).end("too large"); req.destroy(); return; }
    body += c;
  });
  req.on("end", () => { if (!over) done(body); });
}

// ---------- job queue between Claude and the browser tab ----------
interface Job { id: number; kind: string; payload?: unknown }
const queue: Job[] = [];
const waiting = new Map<number, (r: unknown) => void>();
let pollers: http.ServerResponse[] = [];
let lastSeen = 0; let nextJob = 1;

function dispatch() {
  while (queue.length && pollers.length) {
    const res = pollers.shift()!; const job = queue.shift()!;
    res.writeHead(200, { "content-type": "application/json"}); res.end(JSON.stringify(job));
  }
}
async function send(kind: string, payload?: unknown, timeoutMs = 30000): Promise<any> {
  if (Date.now() - lastSeen > 4000) { openBrowser(); await waitFor(() => Date.now() - lastSeen < 4000, 15000); }
  if (Date.now() - lastSeen > 4000) throw new Error(`Linea isn't open. Open ${URL_} in a browser and try again.`);
  const job = { id: nextJob++, kind, payload }; queue.push(job); dispatch();
  return new Promise((res, rej) => {
    const t = setTimeout(() => { waiting.delete(job.id); rej(new Error("Linea did not answer in time")); }, timeoutMs);
    waiting.set(job.id, (r) => { clearTimeout(t); res(r); });
  });
}
const waitFor = (f: () => boolean, ms: number) => new Promise<void>((res) => { const t0 = Date.now(); const i = setInterval(() => { if (f() || Date.now() - t0 > ms) { clearInterval(i); res(); } }, 200); });
let opened = 0;
function openBrowser() {
  if (Date.now() - opened < 20000 || process.env.LINEA_NO_OPEN) return; opened = Date.now();
  const cmd = process.platform === "darwin" ? ["open", URL_] : process.platform === "win32" ? ["cmd", "/c", "start", "", URL_] : ["xdg-open", URL_];
  try { spawn(cmd[0], cmd.slice(1), { stdio: "ignore", detached: true }).unref(); } catch (e) { log("could not open browser", e); }
}

// ---------- HTTP: app files + poll/result ----------
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };
http.createServer((req, res) => {
  const u = new URL(req.url ?? "/", URL_);
  // Block DNS rebinding: a page on evil.example that re-points its name at 127.0.0.1
  // is "same origin" with us and sends no Origin header on GET, but its Host is wrong.
  if (!HOSTS.has(String(req.headers.host ?? "").toLowerCase())) { res.writeHead(421).end(); return; }
  // Only answer local pages: blocks other websites from driving the bridge.
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) { res.writeHead(403).end(); return; }
  // API calls must carry a custom header, which other sites can't send without a CORS preflight we never approve.
  if (u.pathname.startsWith("/api/") && req.headers["x-linea"] !== "1") { res.writeHead(403).end(); return; }
  if (u.pathname === "/api/poll") {
    lastSeen = Date.now(); pollers.push(res);
    const t = setTimeout(() => { pollers = pollers.filter((p) => p !== res); if (!res.writableEnded) { lastSeen = Date.now(); res.writeHead(204).end(); } }, 2500);
    res.on("close", () => { clearTimeout(t); pollers = pollers.filter((p) => p !== res); });
    dispatch(); return;
  }
  // Other local tools (DXF Drafter's open_in_linea) hand drawings to the open Linea tab here.
  if (u.pathname === "/api/status") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ app: "linea", connected: Date.now() - lastSeen < 4000, url: URL_ })); return; }
  if (u.pathname === "/api/open" && req.method === "POST") {
    readBody(req, res, async (body) => {
      try {
        const a = JSON.parse(body); const name = String(a.name ?? "drawing.dxf");
        const r = a.dwg_b64 ? await send("open_dwg", { b64: a.dwg_b64, name }, 120000) : await send("open_dxf", { text: String(a.dxf ?? ""), name });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, name, ...r }));
      } catch (e) { res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: (e as Error).message })); }
    }); return;
  }
  if (u.pathname === "/api/result" && req.method === "POST") {
    readBody(req, res, (body) => {
      try { const { id, result } = JSON.parse(body); waiting.get(id)?.(result); waiting.delete(id); } catch {}
      res.writeHead(200, {}).end("ok");
    }); return;
  }
  let rel: string; try { rel = decodeURIComponent(u.pathname); } catch { res.writeHead(400).end(); return; }
  const file = resolve(join(APP_DIR, rel === "/" ? "index.html" : rel));
  if (!file.startsWith(APP_DIR + sep) || !existsSync(file) || !TYPES[extname(file)]) { res.writeHead(404).end("not found"); return; }
  res.writeHead(200, { "content-type": TYPES[extname(file)], "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" }); res.end(readFileSync(file));
}).listen(PORT, "127.0.0.1", () => log(`Linea at ${URL_}`)).on("error", (e) => log("http error", e.message));

// ---------- MCP over stdio (JSON-RPC 2.0, newline delimited) ----------
const TOOLS = [
  { name: "linea_draw", description: "Draw or edit in the open Linea drawing by running Linea commands (one per line). Call linea_command_reference first if unsure of the syntax. Units are real-world (default mm). Put objects on named layers with `layer NAME color` before drawing them.",
    inputSchema: { type: "object", properties: { commands: { type: "array", items: { type: "string" }, description: "Linea commands, e.g. [\"layer WALLS 7\", \"rect 0,0 6000 4000\"]" }, zoom: { type: "boolean", description: "Zoom to fit afterwards (default true)" } }, required: ["commands"] } },
  { name: "linea_get_drawing", description: "Read the current drawing: units, layers, extents and entities (JSON).", inputSchema: { type: "object", properties: { limit: { type: "number", description: "Max entities to return (default 500)" } } } },
  { name: "linea_open_dxf", description: "Open a DXF file from disk in Linea (for example one made by DXF Drafter or AutoCAD).", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "linea_save_dxf", description: "Save the current Linea drawing to a DXF file on disk (R12, opens in AutoCAD, BricsCAD, LibreCAD, DraftSight).", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "linea_save_svg", description: "Save the current drawing as an SVG image on disk.", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "linea_save_pdf", description: "Plot the drawing to a vector PDF on disk with a title block. paper: A4|A3|A2|A1|A0|LETTER|TABLOID|ANSI-C|ANSI-D; scale: 'fit' or a number N for 1:N; orientation: auto|landscape|portrait. area: extents (whole drawing, default), display (what is on screen in Linea now) or window with corners [x0,y0,x1,y1]. layout: plot that paper space layout at 1:1 instead.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, area: { type: "string", enum: ["extents", "display", "window"] }, window: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4 }, layout: { type: "string" }, paper: { type: "string" }, scale: { type: ["string", "number"] }, orientation: { type: "string" }, title: { type: "string" } }, required: ["path"] } },
  { name: "linea_open_dwg", description: "Open a DWG file from disk in Linea (converted with LibreDWG inside Linea; needs internet the first time to load the reader).", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "linea_clear", description: "Start a new empty drawing (can be undone in Linea).", inputSchema: { type: "object", properties: {} } },
  { name: "linea_run_lisp", description: "Run AutoLISP code in the open Linea drawing (sandboxed interpreter: no disk or network). Good for loops, parametric or calculated geometry. Supports defun/setq/lists/math/strings, (command \"LINE\" '(0 0) '(100 0) \"\"), entmake/entget/entmod, ssget \"X\" with filters, tblsearch, getvar/setvar. Angles are radians. Defining (defun c:NAME ...) adds a command the person can type. Avoid getpoint/entsel unless the person is at the computer: they wait for a click. Returns printed output and the last value.",
    inputSchema: { type: "object", properties: { code: { type: "string", description: "AutoLISP source, e.g. (repeat 5 (command \"circle\" (list (* (setq i (1+ (if i i 0))) 20) 0) 5))" }, zoom: { type: "boolean", description: "Zoom to fit afterwards (default false)" } }, required: ["code"] } },
  { name: "linea_command_reference", description: "Get the Linea command language reference.", inputSchema: { type: "object", properties: {} } },
];

async function callTool(name: string, a: any): Promise<string> {
  switch (name) {
    case "linea_command_reference": return HELP;
    case "linea_run_lisp": {
      const r = await send("lisp", { code: String(a.code ?? ""), zoom: !!a.zoom }, 120000);
      return `${r.ok ? "OK" : "Error"}${r.output ? `\nOutput:\n${r.output}` : ""}${r.value ? `\nValue: ${r.value}` : ""}\nDrawing now has ${r.objects} objects.`;
    }
    case "linea_draw": {
      const cmds = Array.isArray(a.commands) ? a.commands : String(a.commands ?? "").split("\n");
      const r = await send("run", { commands: cmds, zoom: a.zoom });
      const bad = r.results.filter((x: any) => !x.ok);
      return `${r.results.length - bad.length}/${r.results.length} commands ran. Drawing now has ${r.objects} objects.` + (bad.length ? "\nErrors:\n" + bad.map((x: any) => `- ${x.line}: ${x.msg}`).join("\n") : "");
    }
    case "linea_get_drawing": return JSON.stringify(await send("get", { limit: a.limit ?? 500 }));
    case "linea_open_dxf": { const p = resolve(a.path); const r = await send("open_dxf", { text: readFileSync(p, "utf8"), name: p.split(/[\\/]/).pop() }); return `Opened ${p}: ${r.objects} objects on ${r.layers} layers.`; }
    case "linea_save_dxf": { const p = resolve(a.path); const r = await send("export_dxf"); writeFileSync(p, r.dxf); return `Saved ${p}`; }
    case "linea_save_svg": { const p = resolve(a.path); const r = await send("svg"); writeFileSync(p, r.svg); return `Saved ${p}`; }
    case "linea_save_pdf": {
      const p = resolve(a.path); const args: string[] = [];
      if (a.layout) args.push("layout", String(a.layout));
      if (a.area === "window" && Array.isArray(a.window)) args.push("window", `${Number(a.window[0])},${Number(a.window[1])}`, `${Number(a.window[2])},${Number(a.window[3])}`);
      else if (a.area === "display" || a.area === "extents") args.push(a.area);
      if (a.paper) args.push(String(a.paper)); if (a.scale !== undefined) args.push(a.scale === "fit" ? "fit" : `1:${a.scale}`); if (a.orientation) args.push(a.orientation); if (a.title) args.push(a.title);
      const r = await send("pdf", { args }); writeFileSync(p, r.pdf, "latin1"); return `Saved ${p}`;
    }
    case "linea_open_dwg": { const p = resolve(a.path); const r = await send("open_dwg", { b64: readFileSync(p).toString("base64"), name: p.split(/[\\/]/).pop() }, 90000); if (!r.ok) throw new Error(r.error); return `Opened ${p}: ${r.objects} objects on ${r.layers} layers.`; }
    case "linea_clear": await send("clear"); return "Started a new drawing.";
  }
  throw new Error(`Unknown tool ${name}`);
}

const reply = (id: unknown, result: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const fail = (id: unknown, code: number, message: string) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk; let i;
  while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) handle(line); }
});
process.stdin.on("end", () => process.exit(0));
async function handle(line: string) {
  let msg: any; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg; if (id === undefined) return; // notification
  try {
    if (method === "initialize") return reply(id, { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "linea", version: "0.1.0" },
      instructions: "Linea is a 2D CAD app. Use linea_draw with Linea commands to draw live in the user's open Linea window; linea_command_reference gives the syntax." });
    if (method === "ping") return reply(id, {});
    if (method === "tools/list") return reply(id, { tools: TOOLS });
    if (method === "tools/call") {
      try { return reply(id, { content: [{ type: "text", text: await callTool(params.name, params.arguments ?? {}) }] }); }
      catch (e) { return reply(id, { content: [{ type: "text", text: (e as Error).message }], isError: true }); }
    }
    fail(id, -32601, `Method not found: ${method}`);
  } catch (e) { fail(id, -32603, (e as Error).message); }
}
