// Packs the Linea connector (dist/linea-bridge.mjs + the browser app) for MCP apps:
//   connector/out/Linea.mcpb                 one-click Claude Desktop extension (uses Claude's own Node.js)
//   connector/out/linea-claude-connector.zip  the same files in a folder, for Cursor, LM Studio, Ollama and others
// Run `npm run build` first (not build:desktop), then `npm run build:connector`.
import { cpSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";

const FILES = ["linea-bridge.mjs", "index.html", "linea.js", "styles.css"];
for (const f of FILES) if (!existsSync(join("dist", f))) { console.error(`Missing dist/${f}. Run npm run build first.`); process.exit(1); }
// A desktop build points DWG loading at a local libredwg/ folder the connector doesn't ship.
if (readFileSync("dist/index.html", "utf8").includes("linea-config.js")) { console.error("dist/ is a desktop build. Run npm run build (not build:desktop)."); process.exit(1); }

const work = join(tmpdir(), `linea-connector-${process.pid}`), dir = join(work, "linea-connector");
rmSync(work, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
for (const f of FILES) cpSync(join("dist", f), join(dir, f));
for (const f of ["manifest.json", "icon.png", "README.txt"]) cpSync(join("connector", f), join(dir, f));
const out = resolve("connector/out"); rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
// The official packer validates the manifest; it's fetched on demand so it isn't a dependency of Linea.
execFileSync("npx", ["-y", "@anthropic-ai/mcpb@2.1.2", "pack", dir, join(out, "Linea.mcpb")], { stdio: "inherit" });
execFileSync("zip", ["-qrX", join(out, "linea-claude-connector.zip"), "linea-connector"], { cwd: work, stdio: "inherit" });
rmSync(work, { recursive: true, force: true });
console.log("wrote connector/out/Linea.mcpb and connector/out/linea-claude-connector.zip");
