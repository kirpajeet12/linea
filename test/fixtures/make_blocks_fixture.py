# Makes blocks-2018.dxf (blocks, attributes, nested, mirrored, MINSERT) with ezdxf: python3 make_blocks_fixture.py
import ezdxf
doc = ezdxf.new("R2018", setup=True)
doc.layers.add("DOORS", color=3); doc.layers.add("FURN", color=5)
door = doc.blocks.new("DOOR-900", base_point=(0,0))
door.add_line((0,0),(900,0), dxfattribs={"layer":"0"})
door.add_arc((0,0),900,0,90, dxfattribs={"layer":"0","color":0})
door.add_attdef("MARK",(100,100),dxfattribs={"height":100}).dxf.prompt="Door mark"
chair = doc.blocks.new("CHAIR", base_point=(250,250))
chair.add_lwpolyline([(0,0),(500,0),(500,500),(0,500)], close=True, dxfattribs={"layer":"FURN"})
chair.add_circle((250,250),100)
table = doc.blocks.new("TABLE-SET", base_point=(0,0))
table.add_lwpolyline([(0,0),(1200,0),(1200,800),(0,800)], close=True)
table.add_blockref("CHAIR",(600,-300))
table.add_blockref("CHAIR",(600,1100), dxfattribs={"rotation":180})
msp = doc.modelspace()
r = msp.add_blockref("DOOR-900",(1000,0), dxfattribs={"layer":"DOORS"}); r.add_auto_attribs({"MARK":"D01"})
r2 = msp.add_blockref("DOOR-900",(5000,0), dxfattribs={"layer":"DOORS","rotation":90,"xscale":-1}); r2.add_auto_attribs({"MARK":"D02"})
msp.add_blockref("TABLE-SET",(3000,3000), dxfattribs={"xscale":2,"yscale":2})
m = msp.add_blockref("CHAIR",(0,6000)); m.dxf.column_count=3; m.dxf.row_count=2; m.dxf.column_spacing=700; m.dxf.row_spacing=800
msp.add_line((0,-500),(6000,-500))
doc.saveas("blocks2018.dxf")
