"""Clean up a downloaded car model whose mesh is "triangle soup" (every triangle has its own
vertices, so it can't be simplified): weld it, smooth-shade it with sharp edges kept, and
decimate it to a phone-friendly triangle count. scripts/build-cars.mjs does the rest.

    python blender/prep_car.py <in.glb> <out.glb> <ratio> [gentle-material-words]
    (parts whose material name contains one of the comma-separated words, e.g. "tire,rim",
    are only reduced to 3x the ratio: round things show their facets first)
    (or: blender -b -P blender/prep_car.py -- <in.glb> <out.glb> <ratio>)
"""
import sys, math
import bpy, bmesh

argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else sys.argv[1:]
src, dst, ratio = argv[0], argv[1], float(argv[2])
gentle = [w for w in (argv[3] if len(argv) > 3 else '').split(',') if w]

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)

meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
# models come in any unit (cm, inches): weld distance relative to the car's size
size = max(max(o.dimensions) * max(o.scale) for o in meshes)
weld = size * 2e-5
before = after = 0
for o in meshes:
    me = o.data
    if me.users > 1:
        o.data = me = me.copy()
    bm = bmesh.new()
    bm.from_mesh(me)
    before += len(bm.faces)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=weld / max(o.scale))
    bm.to_mesh(me)
    bm.free()
    me.shade_smooth()
    me.set_sharp_from_angle(angle=math.radians(40))
    if len(me.polygons) > 200:
        mod = o.modifiers.new('dec', 'DECIMATE')
        names = ' '.join(m.name.lower() for m in me.materials if m)
        mod.ratio = min(1.0, ratio * 3) if any(w in names for w in gentle) else ratio
        mod.use_collapse_triangulate = True
        bpy.context.view_layer.objects.active = o
        bpy.ops.object.modifier_apply(modifier=mod.name)
    after += len(me.polygons)

bpy.ops.export_scene.gltf(filepath=dst, export_format='GLB', export_normals=True, export_texcoords=True,
                          export_materials='EXPORT', export_yup=True, export_apply=True)
print(f'{src}: {before} -> {after} faces, written {dst}')
