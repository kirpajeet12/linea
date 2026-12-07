import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
mkdirSync("dist", { recursive: true });
await build({ entryPoints: ["src/app.ts"], bundle: true, minify: true, format: "iife", target: "es2020", outfile: "dist/linea.js" });
copyFileSync("app/index.html", "dist/index.html"); copyFileSync("app/styles.css", "dist/styles.css");
// Single-file build (for sharing / hosting as one page)
const html = readFileSync("app/index.html", "utf8")
  .replace('<link rel="stylesheet" href="styles.css" />', () => `<style>${readFileSync("app/styles.css", "utf8")}</style>`)
  .replace('<script src="linea.js"></script>', () => `<script>${readFileSync("dist/linea.js", "utf8").replace(/<\/script/g, "<\\/script")}</script>`);
writeFileSync("dist/linea-standalone.html", html);
console.log("built dist/");
await build({ entryPoints: ["src/bridge.ts"], bundle: true, platform: "node", format: "esm", target: "node18", outfile: "dist/linea-bridge.mjs", banner: { js: "#!/usr/bin/env node" } });
console.log("built dist/linea-bridge.mjs");
