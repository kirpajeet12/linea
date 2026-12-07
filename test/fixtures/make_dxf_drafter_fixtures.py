"""Build test drawings with DXF Drafter's own MCP tools (kirpajeet12/autocad-mcp),
so Linea is tested on exactly what Claude makes there.

    AUTOCAD_MCP_DIR=out python make_dxf_drafter_fixtures.py
"""
import autocad_mcp as d

# 1. Floor plan: every 2D tool and entity type DXF Drafter offers
d.new_drawing("dd-floor-plan", units="mm")
d.add_layer("WALLS", color=7); d.add_layer("DOORS", color=3); d.add_layer("WINDOWS", color=4)
d.add_layer("DIMS", color=1); d.add_layer("TEXT", color=2); d.add_layer("HATCH", color=8); d.add_layer("FURN", color=6)
d.add_entities([
    {"type": "rectangle", "corner": [0, 0], "width": 10000, "height": 7000, "layer": "WALLS"},
    {"type": "rectangle", "corner": [200, 200], "width": 9600, "height": 6600, "layer": "WALLS"},
    {"type": "line", "start": [5000, 200], "end": [5000, 3000], "layer": "WALLS"},
    {"type": "line", "start": [5000, 3900], "end": [5000, 6800], "layer": "WALLS"},
    {"type": "polyline", "points": [[200, 4200], [3000, 4200], [3000, 6800]], "layer": "WALLS"},
    {"type": "arc", "center": [5000, 3000], "radius": 900, "start_angle": 90, "end_angle": 180, "layer": "DOORS"},
    {"type": "line", "start": [5000, 3000], "end": [4100, 3000], "layer": "DOORS"},
    {"type": "rectangle", "corner": [1500, -100], "width": 1800, "height": 400, "layer": "WINDOWS"},
    {"type": "circle", "center": [7500, 2000], "radius": 600, "layer": "FURN"},
    {"type": "hatch", "points": [[5200, 4100], [9600, 4100], [9600, 6600], [5200, 6600]], "pattern": "ANSI31", "scale": 40, "layer": "HATCH"},
    {"type": "hatch", "points": [[400, 400], [1400, 400], [1400, 1400], [400, 1400]], "pattern": "SOLID", "layer": "HATCH", "color": 5},
    {"type": "text", "text": "LIVING", "position": [1200, 2500], "height": 300, "layer": "TEXT"},
    {"type": "mtext", "text": "KITCHEN\\PFloor: tiles", "position": [6000, 3500], "height": 250, "layer": "TEXT"},
    {"type": "text", "text": "Rotated note", "position": [9500, 1000], "height": 200, "rotation": 90, "layer": "TEXT"},
    {"type": "dimension", "p1": [0, 0], "p2": [10000, 0], "base": [0, -800], "layer": "DIMS"},
    {"type": "dimension", "p1": [10000, 0], "p2": [10000, 7000], "base": [10800, 0], "angle": 90, "layer": "DIMS"},
    {"type": "point", "position": [5000, 5000], "layer": "FURN"},
])
d.create_block("CHAIR", [
    {"type": "rectangle", "corner": [-250, -250], "width": 500, "height": 500},
    {"type": "arc", "center": [0, 250], "radius": 250, "start_angle": 0, "end_angle": 180},
])
for i, (x, y) in enumerate([(6900, 1200), (8100, 1200), (6900, 2800), (8100, 2800)]):
    d.insert_block("CHAIR", [x, y], rotation=90 * i, layer="FURN")
print(d.drawing_info())

# 2. 3D model: every 3D shape kind
d.new_drawing("dd-3d-shapes", units="mm")
d.add_layer("SOLIDS", color=4); d.add_layer("WIRE", color=2)
d.add_3d_shapes([
    {"type": "box", "origin": [0, 0, 0], "size": [100, 60, 40], "layer": "SOLIDS"},
    {"type": "cylinder", "center": [180, 30, 0], "radius": 30, "height": 80, "layer": "SOLIDS"},
    {"type": "cone", "center": [280, 30, 0], "radius": 30, "height": 70, "layer": "SOLIDS"},
    {"type": "sphere", "center": [380, 30, 30], "radius": 30, "layer": "SOLIDS"},
    {"type": "torus", "center": [500, 30, 15], "radius": 40, "tube_radius": 12, "layer": "SOLIDS"},
    {"type": "pyramid", "center": [620, 30, 0], "size": [60, 60], "height": 70, "layer": "SOLIDS"},
    {"type": "extrude", "points": [[0, 120], [80, 120], [80, 160], [40, 200], [0, 160]], "height": 50, "layer": "SOLIDS"},
    {"type": "revolve", "points": [[0, 0], [30, 0], [30, 10], [15, 30], [15, 60], [0, 60]], "center": [200, 160, 0], "layer": "SOLIDS"},
    {"type": "box", "origin": [300, 130, 0], "size": [60, 60, 60], "as": "solid", "layer": "SOLIDS"},
    {"type": "line3d", "start": [0, 250, 0], "end": [100, 250, 50], "layer": "WIRE"},
    {"type": "polyline3d", "points": [[150, 250, 0], [200, 280, 20], [250, 250, 40]], "layer": "WIRE"},
    {"type": "face3d", "points": [[300, 240, 0], [360, 240, 0], [360, 290, 30], [300, 290, 30]], "layer": "WIRE"},
])
print(d.drawing_info())
