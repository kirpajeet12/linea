# Contributing to Linea

Thanks for helping build a free CAD program. People and AI coding agents are both welcome.

## Quick start

1. **Fork** the repository and create a branch from `main`.
2. `npm ci`, then `npm run typecheck`, `npm test` and `npm run build`.
3. Make your change with a test, rebuild, and commit `dist/` along with `src/`.
4. Open a **pull request** against `main` and fill in the template. CI must pass and a
   maintainer must approve it. Nobody pushes to `main` directly, maintainers included.

[AGENTS.md](AGENTS.md) has the code map, how to add a command or entity, and the rules.
It is written for AI agents but it's the fastest way in for humans too.

## Finding something to do

- [`good first issue`](https://github.com/kirpajeet12/linea/labels/good%20first%20issue):
  scoped for one PR, with the files to touch.
- [`help wanted`](https://github.com/kirpajeet12/linea/labels/help%20wanted): bigger
  features from the AutoCAD gap list. Comment on the issue first so two people don't build
  the same thing.
- Real-world DXF/DWG files that Linea opens wrongly are very valuable bug reports.

## Using an AI coding agent

Point Claude Code, Copilot, Cursor, Codex or any other agent at an issue; it will read
`AGENTS.md` (Claude Code reads it through `CLAUDE.md`). You are the author of the PR:

- Tick the AI box in the PR template and name the tool.
- Read every line before you open the PR, and be ready to answer review questions.
- Show it working: commands you ran, plus a screenshot or DXF for drawing features.
- One issue per PR. Mass automated PRs get closed.

## Rules that keep Linea safe

- Never commit secrets, API keys, licence keys, signing keys or `.env` files.
- Don't add new network calls, native (Tauri) commands or dependencies without saying why
  in the PR. These get extra review, as does anything in `src-tauri/`, `src/bridge.ts`
  and `.github/`.
- Don't loosen the Content Security Policy in `src-tauri/tauri.conf.json`.
- Security problems go through private reporting, see [SECURITY.md](SECURITY.md).
- Linea is an original program: don't copy code, icons or text from AutoCAD or other
  closed-source CAD software.

## Contributor Licence Agreement

Before your first pull request is merged, you sign the [Linea CLA](CLA.md) once: the CLA
Assistant bot comments on the PR with a link, you click it and sign in with GitHub. You keep
the copyright in your work. The CLA lets Linea stay GPL **and** be offered under other
licences later; every version that includes your code stays available under the GPL.
If an AI agent opened the PR from your account, you sign it, because you're the author.
