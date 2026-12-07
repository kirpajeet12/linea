Linea connector: let Claude (or any MCP app) draw live in Linea
==============================================================
Full guide with screenshots: https://linea.getcrewbrew.com/connect.html

Claude Desktop: you don't need this folder. Download Linea.mcpb from the guide and
double-click it. Claude Desktop installs it with its own Node.js.

Everything else needs Node.js 18 or later (https://nodejs.org). Put this folder in
your home folder, so the bridge is at:
  Mac:      /Users/YOUR-NAME/linea-connector/linea-bridge.mjs
  Windows:  C:\Users\YOUR-NAME\linea-connector\linea-bridge.mjs

Claude Code (run in a terminal):
  Mac:      claude mcp add --scope user linea -- node "$HOME/linea-connector/linea-bridge.mjs"
  Windows:  claude mcp add --scope user linea -- node "$env:USERPROFILE\linea-connector\linea-bridge.mjs"

Cursor, LM Studio, Windsurf, ollmcp (Ollama) and most other MCP apps take this
block in their mcp.json (use your real path; on Windows write \\ for each \):
  {
    "mcpServers": {
      "linea": { "command": "node", "args": ["/Users/YOUR-NAME/linea-connector/linea-bridge.mjs"] }
    }
  }

Then ask: "Draw a 200 x 120 mm mounting plate with four 12 mm holes 20 mm in from
each corner, and dimension it." Linea opens in your browser at http://127.0.0.1:5179
and the drawing appears as the AI works. The bridge only listens on 127.0.0.1.
Linea is free software under GPL-3.0-or-later.
