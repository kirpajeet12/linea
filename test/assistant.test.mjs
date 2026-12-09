// Claude inside Linea: the tool loop, one-step undo and error handling, with a fake Claude API.
// Run with `node test/assistant.test.mjs` (no network, no API key).
import { build } from "esbuild";
const out = await build({ stdin: { contents: 'export * from "./src/model"; export * from "./src/commands"; export * from "./src/assistant"; export { default as Anthropic } from "@anthropic-ai/sdk";', resolveDir: ".", loader: "ts" }, bundle: true, format: "esm", write: false, platform: "node" });
const m = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
let fails = 0; const ok = (c, msg) => { if (!c) { fails++; console.log("FAIL", msg); } else console.log("ok  ", msg); };

// A fake client: each call to beta.messages.stream returns the next scripted message (or throws).
function fakeClient(script) {
  const calls = [];
  return { calls, beta: { messages: { stream(params) {
    calls.push(structuredClone(params)); const next = script.shift(); const handlers = {};
    return { on(ev, f) { handlers[ev] = f; return this; }, abort() {},
      async finalMessage() {
        if (next instanceof Error) throw next;
        for (const b of next.content) if (b.type === "text") handlers.text?.(b.text);
        return { id: "msg", type: "message", role: "assistant", model: params.model, usage: {}, stop_details: null, ...next };
      } };
  } } } };
}
function setup(script) {
  const d = new m.Drawing(); const ctx = { dwg: d, last: { x: 0, y: 0 }, selection: new Set() };
  let changes = 0;
  const host = {
    run: (s) => { const r = m.runScript(ctx, s); return { ok: r.ok, results: r.results, objects: d.entities.length }; },
    lisp: async () => ({ ok: true, value: "nil", output: "", objects: d.entities.length }),
    info: (limit, layer) => ({ units: d.units, layers: d.layers.map((l) => l.name), entities: d.entities.filter((e) => !layer || e.layer === layer).slice(0, limit), total: d.entities.length }),
    summary: () => `units ${d.units}; ${d.entities.length} objects`,
    picture: () => null,
    beginGroup: () => d.beginGroup(), endGroup: () => d.endGroup(), changed: () => changes++,
  };
  const client = fakeClient(script);
  return { d, client, a: new m.LineaAssistant(host, { apiKey: "test", client }), changes: () => changes };
}
const use = (id, name, input) => ({ type: "tool_use", id, name, input });

// 1. Draw with tools, then answer
{ const { d, client, a } = setup([
    { stop_reason: "tool_use", content: [{ type: "text", text: "Drawing the room." }, use("t1", "linea_commands", { commands: "layer WALLS 7\nrect 0,0 6000 4000\nundo\ncircle 3000,2000 500" })] },
    { stop_reason: "tool_use", content: [use("t2", "get_drawing", { layer: "WALLS" }), use("t3", "view_drawing", { zoom_extents: true })] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Drew a 6000 x 4000 room on WALLS." }] },
  ]);
  d.checkpoint(); m.runScript({ dwg: d, last: { x: 0, y: 0 }, selection: new Set() }, "line 0,0 -100,-100"); // the user's own earlier work
  const tools = []; let text = "";
  const last = await a.send("draw a room", { text: (t) => (text += t), tool: (n, i, r, good) => tools.push({ n, r, good }) });
  ok(last === "Drew a 6000 x 4000 room on WALLS.", "returns Claude's final text");
  ok(text.includes("Drawing the room.") && text.includes("Drew a 6000"), "streams text as it arrives");
  ok(d.entities.length === 3 && d.entities.filter((e) => e.layer === "WALLS").length === 2, "commands ran in the drawing");
  ok(tools[0].r.includes("SKIPPED undo"), "Claude can't run undo itself");
  ok(JSON.parse(tools[1].r).total === 3 && JSON.parse(tools[1].r).entities.length === 2, "get_drawing filters by layer");
  ok(!tools[2].good, "view_drawing without a canvas is an error result, not a crash");
  ok(client.calls.length === 3, "three API calls for two tool rounds");
  const p = client.calls[0];
  ok(p.model === "claude-opus-5-5" && p.output_config.effort === "medium" && p.thinking.type === "adaptive", "Opus 5.5, adaptive thinking, medium effort by default");
  ok(p.fallbacks === "default" && p.betas.includes("server-side-fallback-2026-07-01"), "refusal fallbacks on");
  ok(p.tools.every((t) => t.eager_input_streaming && t.input_schema.additionalProperties === false), "tools stream their input and have closed schemas");
  ok(p.messages[0].content[0].text.startsWith("<drawing>units mm; 1 objects</drawing>"), "each message carries a drawing summary");
  const roles = a.messages.map((x) => x.role).join(",");
  ok(roles === "user,assistant,user,assistant,user,assistant", `history alternates (${roles})`);
  ok(a.messages[4].content.length === 2, "parallel tool results go back in one message");
  d.undo(); ok(d.entities.length === 1 && d.entities[0].type === "line", "one Undo removes everything Claude did and keeps the user's work");
}
// 2. API error: history rolls back so the next message still works
{ const err = new m.Anthropic.AuthenticationError(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, "invalid x-api-key", new Headers());
  const { a, d } = setup([
    { stop_reason: "tool_use", content: [use("t1", "linea_commands", { commands: "circle 0,0 10" })] },
    err,
    { stop_reason: "end_turn", content: [{ type: "text", text: "Hi" }] },
  ]);
  let threw = null; try { await a.send("draw"); } catch (e) { threw = e; }
  ok(threw?.status === 401, "API errors reach the app (to show a friendly message)");
  ok(a.messages.length === 0, "a failed exchange is dropped from the history");
  d.undo(); ok(d.entities.length === 0, "and what it drew is still one Undo");
  ok((await a.send("hello")) === "Hi", "the next message works");
}
// 3. Bad tool input and refusal
{ const { a } = setup([
    { stop_reason: "tool_use", content: [use("t1", "linea_commands", { commands: 42 })] },
    { stop_reason: "refusal", content: [] },
  ]);
  const tools = []; const last = await a.send("x", { tool: (n, i, r, good) => tools.push({ r, good }) });
  ok(!tools[0].good && /must be a string/.test(tools[0].r), "invalid tool input is reported back to Claude");
  ok(last === "Claude declined this request.", "a refusal ends the turn with a plain message");
}
// 4. Cut-off tool input is never run
{ const { a, d } = setup([{ stop_reason: "max_tokens", content: [use("t1", "linea_commands", { commands: "circle 0,0 10" })] }]);
  let threw = null; try { await a.send("x"); } catch (e) { threw = e; }
  ok(threw && d.entities.length === 0, "max_tokens with a tool call: nothing runs");
}
console.log(fails ? `\n${fails} FAILED` : "\nall assistant tests passed"); process.exit(fails ? 1 : 0);
