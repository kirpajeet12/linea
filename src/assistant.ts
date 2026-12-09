// Claude inside Linea: a chat that can read, draw in and explain the open drawing.
// The loop runs in the app itself and talks to the Claude API with the user's own key,
// so nothing goes through a Linea server. Claude acts through the same command layer
// as the command bar, LISP console and MCP bridge, so it can do exactly what a user can.
// No DOM here: app.ts supplies the host, which keeps this file testable in Node.
import Anthropic from "@anthropic-ai/sdk";
import { HELP } from "./commands";

import Beta = Anthropic.Beta;

export const MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5 (best)" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (faster, cheaper)" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5 (quickest)" },
] as const;
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** What the assistant needs from the app. */
export interface AssistantHost {
  /** Run Linea commands (one per line) and return what happened to each line. */
  run(commands: string): { ok: boolean; results: { line: string; ok: boolean; msg?: string }[]; objects: number };
  /** Run AutoLISP code. */
  lisp(code: string): Promise<{ ok: boolean; value?: string; output: string; objects: number }>;
  /** Layers, layouts, blocks and entities as plain JSON. */
  info(limit: number, layer?: string): unknown;
  /** One-line summary sent with every message, so Claude always knows roughly what is open. */
  summary(): string;
  /** A PNG of the current view, base64, or null when there is no canvas (tests). */
  picture(zoomExtents: boolean): string | null;
  /** Wrap one Claude answer in a single undo step. */
  beginGroup(): boolean; endGroup(): void;
  /** The drawing changed: redraw panels. */
  changed(): void;
}
export interface AssistantEvents {
  text?(delta: string): void;
  tool?(name: string, input: Record<string, unknown>, result: string, ok: boolean): void;
}
export interface AssistantOptions {
  apiKey: string; model?: string; effort?: Effort;
  /** For a future licence-tied proxy; defaults to the Claude API. */
  baseURL?: string;
  /** Tests pass a fake client. */
  client?: Pick<Anthropic, "beta">;
}

export const SYSTEM = `You are Claude, built into Linea, a free 2D CAD program (GPL). You work on the drawing the user has open, through tools.

- To draw or edit, call linea_commands with Linea commands, one per line. Prefer it over LISP; use linea_lisp for loops, maths or AutoLISP the user gives you.
- Read the drawing with get_drawing before editing objects you did not draw yourself. Entity ids come from there.
- After drawing something non-trivial, call view_drawing once to check it looks right, and fix what is wrong.
- Use real-world drawing units (the drawing's units are in the summary). Put each kind of object on its own layer ("layer NAME color") before drawing it. Dimension key overall sizes when you draw a design.
- Never run undo or redo yourself: the user can undo everything you did in this answer with one Undo. Erase or modify instead.
- When asked to explain or check a drawing, look at it (get_drawing, view_drawing) and answer in plain words: what it is, sizes, layers, problems you notice.
- Keep replies short and plain. Say what you drew or changed, with key sizes. No Markdown tables.

Linea command reference:
${HELP}`;

const TOOLS: Beta.BetaTool[] = [
  { name: "linea_commands", description: "Run Linea commands in the open drawing, one per line (same language as the command bar). Returns each line's result. Use this to draw, edit, set layers, add dimensions, layouts and title blocks.",
    input_schema: { type: "object", properties: { commands: { type: "string", description: "Linea commands, one per line." } }, required: ["commands"], additionalProperties: false } },
  { name: "linea_lisp", description: "Run AutoLISP code in Linea's sandboxed interpreter (command, entmake, ssget, getpoint-free code). Returns the value and printed output.",
    input_schema: { type: "object", properties: { code: { type: "string", description: "AutoLISP source." } }, required: ["code"], additionalProperties: false } },
  { name: "get_drawing", description: "Read the open drawing as JSON: units, layers, layouts, blocks, extents and entities (id, type, layer, geometry). Use the layer filter on big drawings.",
    input_schema: { type: "object", properties: { limit: { type: "integer", description: "Most entities to return (default 200, max 1000)." }, layer: { type: "string", description: "Only entities on this layer." } }, additionalProperties: false } },
  { name: "view_drawing", description: "See a picture of the drawing as it is on screen. Set zoom_extents to fit the whole drawing first.",
    input_schema: { type: "object", properties: { zoom_extents: { type: "boolean" } }, additionalProperties: false } },
];
// Inputs can be long command lists; stream them as they are written.
for (const t of TOOLS) t.eager_input_streaming = true;

// Undo/redo from Claude would fight the one-step undo of its own answer.
const UNDO_LINE = /^\s*(undo|u|redo)\b/i;

export class LineaAssistant {
  readonly messages: Beta.BetaMessageParam[] = [];
  model: string; effort: Effort;
  private client: Pick<Anthropic, "beta">;
  private stream: { abort(): void } | null = null;
  private stopped = false;

  constructor(private host: AssistantHost, opts: AssistantOptions) {
    this.model = opts.model ?? MODELS[0].id; this.effort = opts.effort ?? "medium";
    // The key belongs to the user and stays on their computer; the browser talks to the API directly.
    this.client = opts.client ?? new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL, dangerouslyAllowBrowser: true });
  }
  get busy() { return this.stream !== null; }
  reset() { this.messages.length = 0; }
  stop() { this.stopped = true; this.stream?.abort(); }

  /** Send one user message and run tools until Claude is done. Resolves with Claude's last text. */
  async send(text: string, on: AssistantEvents = {}): Promise<string> {
    this.stopped = false;
    const start = this.messages.length;
    this.messages.push({ role: "user", content: [{ type: "text", text: `<drawing>${this.host.summary()}</drawing>\n\n${text}` }] });
    const grouped = this.host.beginGroup();
    let last = "", retries = 0;
    try {
      for (let turn = 0; turn < 40 && !this.stopped; turn++) {
        const s = this.client.beta.messages.stream({
          model: this.model, max_tokens: 64000, system: SYSTEM, tools: TOOLS, messages: this.messages,
          thinking: { type: "adaptive" }, output_config: { effort: this.effort },
          cache_control: { type: "ephemeral" },
          // If one model declines, the API retries on a suitable fallback in the same call.
          betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
        });
        this.stream = s;
        s.on("text", (d: string) => on.text?.(d));
        let msg: Beta.BetaMessage;
        try { msg = await s.finalMessage(); retries = 0; }
        catch (err) {
          // A dropped connection or unparseable streamed tool input: try the turn again, twice at most.
          if (this.stopped || err instanceof Anthropic.APIError || retries++ >= 2) throw err;
          continue;
        } finally { this.stream = null; }
        last = msg.content.filter((b): b is Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("");
        if (msg.stop_reason === "pause_turn") { this.messages.push({ role: "assistant", content: msg.content }); continue; }
        const uses = msg.content.filter((b): b is Beta.BetaToolUseBlock => b.type === "tool_use");
        if (msg.stop_reason === "refusal") { last ||= "Claude declined this request."; break; }
        // Never run tools whose input may be cut off.
        if (msg.stop_reason === "max_tokens" && uses.length) throw new Error("Claude's answer was cut off. Ask for a smaller step.");
        this.messages.push({ role: "assistant", content: msg.content });
        if (!uses.length || msg.stop_reason !== "tool_use") break;
        const results: Beta.BetaToolResultBlockParam[] = [];
        for (const u of uses) results.push(await this.runTool(u, on));
        this.messages.push({ role: "user", content: results });
      }
      return last;
    } catch (err) {
      // Leave the history in a state the API accepts: drop this exchange if it never finished cleanly.
      if (this.messages.at(-1)?.role === "user") this.messages.length = start;
      throw err;
    } finally {
      if (grouped) this.host.endGroup();
      this.host.changed();
    }
  }

  private async runTool(u: Beta.BetaToolUseBlock, on: AssistantEvents): Promise<Beta.BetaToolResultBlockParam> {
    const input = (u.input ?? {}) as Record<string, unknown>;
    const done = (content: string | Beta.BetaToolResultBlockParam["content"], ok = true, shown = typeof content === "string" ? content : "(picture)") => {
      on.tool?.(u.name, input, shown, ok); return { type: "tool_result" as const, tool_use_id: u.id, content, ...(ok ? {} : { is_error: true }) };
    };
    const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : null);
    try {
      switch (u.name) {
        case "linea_commands": {
          const cmds = str("commands"); if (cmds === null) return done("commands must be a string", false);
          const lines = cmds.split(/\r?\n/), blocked = lines.filter((l) => UNDO_LINE.test(l));
          const r = this.host.run(lines.filter((l) => !UNDO_LINE.test(l)).join("\n")); this.host.changed();
          const out = r.results.map((x) => `${x.ok ? "ok" : "ERROR"} ${x.line}${x.msg ? ": " + x.msg : ""}`);
          for (const b of blocked) out.push(`SKIPPED ${b.trim()}: undo/redo is for the user; erase or modify instead`);
          return done(`${out.join("\n")}\nObjects in drawing: ${r.objects}`, r.ok);
        }
        case "linea_lisp": {
          const code = str("code"); if (code === null) return done("code must be a string", false);
          const r = await this.host.lisp(code); this.host.changed();
          return done(`${r.ok ? "Value" : "Error"}: ${r.value ?? ""}\n${r.output}\nObjects in drawing: ${r.objects}`.trim(), r.ok);
        }
        case "get_drawing": {
          const limit = Math.max(1, Math.min(1000, Number.isInteger(input.limit) ? (input.limit as number) : 200));
          return done(JSON.stringify(this.host.info(limit, str("layer") ?? undefined)));
        }
        case "view_drawing": {
          const png = this.host.picture(input.zoom_extents === true);
          if (!png) return done("No picture available here. Use get_drawing.", false);
          return done([{ type: "image", source: { type: "base64", media_type: "image/png", data: png } }]);
        }
        default: return done(`Unknown tool ${u.name}`, false);
      }
    } catch (err) { return done((err as Error).message, false); }
  }
}
