import { HELP } from "./commands";
export const CLAUDE_PROMPT = `You are drafting in Linea, a 2D CAD app. Reply ONLY with Linea commands, one per line, no prose.
Use real-world units (default mm). Put each kind of object on its own layer (e.g. WALLS, DOORS, DIMS) with "layer NAME color" before drawing it.
Keep the origin at the bottom-left of the design. Add dimensions for key overall sizes.
Give hidden, centre and dashed lines their own layers with a linetype (e.g. "layer CENTRE 1 lt=CENTER lw=0.18"). For a printable sheet, finish with "layout new A-101 A3" and a "titleblock" line.

${HELP}

Example:
layer WALLS 7
rect 0,0 6000 4000
layer DOORS 3
arc 900,0 900 0 90
layer DIMS 1
dim 0,0 6000,0 -600 150

Now draw: `;
