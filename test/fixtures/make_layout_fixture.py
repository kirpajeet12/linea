"""Make test/fixtures/ezdxf-layouts.dxf: a DXF 2000 file with linetypes, lineweights and two
paper-space layouts, written by ezdxf (pip install ezdxf), to check Linea reads what other
programs write. Run from the repo root: python3 test/fixtures/make_layout_fixture.py"""
import ezdxf

doc = ezdxf.new("R2000", setup=["linetypes"])
doc.header["$LTSCALE"] = 2.0
doc.header["$INSUNITS"] = 4  # mm
doc.layers.add("WALLS", color=7, linetype="DASHED", lineweight=50)
doc.layers.add("NOPLOT", color=3).dxf.plot = 0
msp = doc.modelspace()
msp.add_lwpolyline([(0, 0), (8000, 0), (8000, 5000), (0, 5000)], close=True, dxfattribs={"layer": "WALLS"})
msp.add_line((0, 2500), (8000, 2500), dxfattribs={"linetype": "CENTER", "lineweight": 18})
msp.add_circle((4000, 2500), 600)

# Layout 1: A3 landscape with 10 mm margins, one viewport at 1:50
a = doc.layouts.new("A-101 Plan")
a.page_setup(size=(420, 297), margins=(10, 10, 10, 10), units="mm")
a.add_viewport(center=(200, 140), size=(380, 240), view_center_point=(4000, 2500), view_height=240 * 50)
a.add_line((0, 0), (390, 0), dxfattribs={"lineweight": 70})
a.add_text("PLAN 1:50", dxfattribs={"height": 5, "insert": (10, 10)})

# Layout 2: A4 portrait, two viewports at 1:100 and 1:20
b = doc.layouts.new("Details")
b.page_setup(size=(210, 297), margins=(0, 0, 0, 0), units="mm")
b.add_viewport(center=(105, 220), size=(180, 120), view_center_point=(4000, 2500), view_height=120 * 100)
b.add_viewport(center=(105, 80), size=(180, 120), view_center_point=(4000, 2500), view_height=120 * 20)
b.add_circle((105, 150), 5)

doc.saveas("test/fixtures/ezdxf-layouts.dxf")
