// Prepares dist/ for the desktop app: copies LibreDWG's WebAssembly next to the app
// so DWG opening works offline, and points Linea at it.
import { cpSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
const src = "node_modules/@mlightcad/libredwg-web/wasm";
if (!existsSync(src)) { console.error("Run npm install first (needs @mlightcad/libredwg-web)."); process.exit(1); }
mkdirSync("dist/libredwg", { recursive: true });
for (const f of ["libredwg-web.js", "libredwg-web.wasm"]) cpSync(`${src}/${f}`, `dist/libredwg/${f}`);
// Config goes in its own file, not an inline <script>, so the app's CSP can stay strict.
writeFileSync("dist/linea-config.js", 'window.LINEA_LIBREDWG_BASE = new URL("libredwg/", location.href).href;\n');
const html = readFileSync("dist/index.html", "utf8");
if (!html.includes("linea-config.js")) writeFileSync("dist/index.html", html.replace('<script src="linea.js">', '<script src="linea-config.js"></script>\n<script src="linea.js">'));
console.log("desktop assets ready");
