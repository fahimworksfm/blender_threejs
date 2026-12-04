"""Build the hangout-spot scenes in Blender and export them as GLB for Three.js.

Reads  public/data/<id>.json   (made by scripts/fetch-data.mjs)
Writes public/models/<id>.glb  (streets, lot, stall paint, curbs, buildings, light poles)
       public/models/car_sedan.glb, public/models/car_suv.glb

Run with Blender:          blender -b -P blender/build_scene.py
or with the bpy module:    python blender/build_scene.py          (pip install bpy)
Optional: -- big           to build only one spot

Coordinates: data is metres, x = east, y = north. Blender is Z-up; the glTF exporter
turns that into Three.js Y-up (x, y, z) -> (x, z, -y).

Material names matter: the web app looks for them (e.g. "Paint" on cars is recoloured
per person, "LampGlow" drives the night lights, "Building" gets lit windows).
"""
import bpy, bmesh, json, math, os, sys
from mathutils import Vector

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DATA = os.path.join(ROOT, "public", "data")
OUT = os.path.join(ROOT, "public", "models")
os.makedirs(OUT, exist_ok=True)


# ---------------------------------------------------------------- helpers
def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def mat(name, color, rough=0.8, metal=0.0, emit=None, strength=1.0, alpha=1.0):
    m = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes.get("Principled BSDF")
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    if emit:
        b.inputs["Emission Color"].default_value = (*emit, 1)
        b.inputs["Emission Strength"].default_value = strength
    if alpha < 1:
        b.inputs["Alpha"].default_value = alpha
        m.surface_render_method = "BLENDED"
    return m


class MeshBuilder:
    """Accumulates geometry for one object/material so the GLB stays light."""

    def __init__(self, name, material):
        self.name, self.material = name, material
        self.bm = bmesh.new()

    def poly(self, pts, z=0.0, height=0.0):
        """Flat polygon at z, optionally extruded up by height (walls + roof)."""
        if len(pts) < 3:
            return
        if signed_area(pts) < 0:
            pts = list(reversed(pts))
        vs = [self.bm.verts.new((x, y, z)) for x, y in pts]
        try:
            f = self.bm.faces.new(vs)
        except ValueError:
            return
        if height > 0:
            r = bmesh.ops.extrude_face_region(self.bm, geom=[f])
            top = [e for e in r["geom"] if isinstance(e, bmesh.types.BMVert)]
            bmesh.ops.translate(self.bm, vec=(0, 0, height), verts=top)
            bmesh.ops.delete(self.bm, geom=[f], context="FACES")  # bottom never seen

    def quad(self, a, b, c, d):
        vs = [self.bm.verts.new(p) for p in (a, b, c, d)]
        self.bm.faces.new(vs)

    def box(self, center, size, rot_z=0.0):
        cx, cy, cz = center
        sx, sy, sz = (s / 2 for s in size)
        c, s = math.cos(rot_z), math.sin(rot_z)
        def P(u, v, w):
            return (cx + u * c - v * s, cy + u * s + v * c, cz + w)
        v = [self.bm.verts.new(P(u, vv, w)) for u in (-sx, sx) for vv in (-sy, sy) for w in (-sz, sz)]
        for idx in ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)):
            self.bm.faces.new([v[i] for i in idx])

    def cylinder(self, center, radius, height, seg=10, axis="z", rot_z=0.0):
        cx, cy, cz = center
        c0, s0 = math.cos(rot_z), math.sin(rot_z)
        rings = []
        for h in (-height / 2, height / 2):
            ring = []
            for i in range(seg):
                a = 2 * math.pi * i / seg
                if axis == "z":
                    p = (radius * math.cos(a), radius * math.sin(a), h)
                else:  # wheel: axis along local y
                    p = (radius * math.cos(a), h, radius * math.sin(a))
                u, v, w = p
                ring.append(self.bm.verts.new((cx + u * c0 - v * s0, cy + u * s0 + v * c0, cz + w)))
            rings.append(ring)
        for i in range(seg):
            j = (i + 1) % seg
            self.bm.faces.new([rings[0][i], rings[0][j], rings[1][j], rings[1][i]])
        self.bm.faces.new(list(reversed(rings[0])))
        self.bm.faces.new(rings[1])

    def ribbon(self, line, width, z, cap=True):
        """Thick polyline (streets, sidewalks, paint) as a strip of quads."""
        hw = width / 2
        for i in range(1, len(line)):
            (ax, ay), (bx, by) = line[i - 1], line[i]
            dx, dy = bx - ax, by - ay
            L = math.hypot(dx, dy)
            if L < 1e-3:
                continue
            nx, ny = -dy / L * hw, dx / L * hw
            self.quad((ax + nx, ay + ny, z), (ax - nx, ay - ny, z), (bx - nx, by - ny, z), (bx + nx, by + ny, z))
        if cap:  # round joints so corners have no gaps
            for x, y in line:
                self.disc((x, y), hw, z)

    def disc(self, c, r, z, seg=10):
        vs = [self.bm.verts.new((c[0] + r * math.cos(2 * math.pi * i / seg), c[1] + r * math.sin(2 * math.pi * i / seg), z)) for i in range(seg)]
        self.bm.faces.new(vs)

    def finish(self, collection=None, smooth=False):
        if not self.bm.verts:
            self.bm.free()
            return None
        me = bpy.data.meshes.new(self.name)
        bmesh.ops.recalc_face_normals(self.bm, faces=self.bm.faces)
        self.bm.to_mesh(me)
        self.bm.free()
        if smooth:
            me.shade_smooth()
        me.materials.append(self.material)
        ob = bpy.data.objects.new(self.name, me)
        (collection or bpy.context.scene.collection).objects.link(ob)
        return ob


def signed_area(pts):
    return sum(pts[i - 1][0] * pts[i][1] - pts[i][0] * pts[i - 1][1] for i in range(len(pts))) / 2


def export(path):
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", export_apply=True, export_yup=True,
        export_materials="EXPORT", export_cameras=False, export_lights=False,
    )
    print("wrote", os.path.relpath(path, ROOT), f"{os.path.getsize(path) / 1024:.0f} KB")


# ---------------------------------------------------------------- materials
def scene_materials():
    return dict(
        ground=mat("Ground", (0.16, 0.16, 0.17), 0.95),
        sidewalk=mat("Sidewalk", (0.34, 0.33, 0.31), 0.9),
        road=mat("Road", (0.07, 0.07, 0.075), 0.85),
        lot=mat("LotAsphalt", (0.095, 0.095, 0.1), 0.8),
        paint=mat("StallPaint", (0.85, 0.85, 0.8), 0.6),
        yellow=mat("RoadYellow", (0.85, 0.62, 0.1), 0.6),
        curb=mat("Curb", (0.5, 0.49, 0.46), 0.9),
        building=mat("Building", (0.42, 0.38, 0.34), 0.9),
        roof=mat("Roof", (0.2, 0.2, 0.21), 0.95),
        metal=mat("PoleMetal", (0.25, 0.26, 0.27), 0.5, 0.8),
        glow=mat("LampGlow", (1.0, 0.85, 0.6), 0.4, emit=(1.0, 0.72, 0.42), strength=6.0),
    )


# ---------------------------------------------------------------- the spot
def build_spot(path):
    reset()
    d = json.load(open(path))
    M = scene_materials()
    R = 200
    # ground
    g = MeshBuilder("Ground", M["ground"])
    g.poly([(-R, -R), (R, -R), (R, R), (-R, R)], z=-0.05)
    g.finish()

    # streets: draw widest first, each class a hair higher so crossings don't flicker
    roads = MeshBuilder("Streets", M["road"])
    walks = MeshBuilder("Sidewalks", M["sidewalk"])
    yellow = MeshBuilder("CenterLines", M["yellow"])
    order = {"trunk": 0, "primary": 1, "secondary": 2, "tertiary": 3, "residential": 4, "unclassified": 4, "living_street": 5, "service": 6, "sidewalk": 7}
    for r in sorted(d["roads"], key=lambda r: order.get(r["kind"], 9)):
        if r["kind"] == "sidewalk":
            walks.ribbon(r["line"], r["w"], 0.12)
            continue
        z = 0.0 + order.get(r["kind"], 9) * 0.004
        roads.ribbon(r["line"], r["w"], z)
        if r["kind"] in ("trunk", "primary", "secondary", "tertiary") and not r.get("oneway"):
            for off in (-0.12, 0.12):
                line = offset_line(r["line"], off)
                yellow.ribbon(line, 0.12, z + 0.01, cap=False)
    roads.finish(); walks.finish(); yellow.finish()

    # the lot: asphalt + raised curb around it
    lot = MeshBuilder("Lot", M["lot"])
    lot.poly(d["lot"]["poly"], z=0.06)
    lot.finish()
    curb = MeshBuilder("LotCurb", M["curb"])
    ring = d["lot"]["poly"] + [d["lot"]["poly"][0]]
    for i in range(1, len(ring)):
        a, b = ring[i - 1], ring[i]
        L = math.hypot(b[0] - a[0], b[1] - a[1])
        if L < 0.2:
            continue
        ang = math.atan2(b[1] - a[1], b[0] - a[0])
        curb.box(((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, 0.11), (L + 0.3, 0.3, 0.15), ang)
    curb.finish()

    # stall paint: the two side lines of every stall (shared lines just overlap)
    paint = MeshBuilder("StallLines", M["paint"])
    for s in d["stalls"]:
        cx, cy = s["c"]
        a = s["a"]
        c, sn = math.cos(a), math.sin(a)
        for side in (-1.35, 1.35):
            # line runs along the stall depth (5.5 m), offset sideways by half the width
            px, py = cx - side * sn, cy + side * c
            paint.box((px, py, 0.075), (5.3, 0.1, 0.01), a)
    paint.finish()

    # buildings: walls + flat roof as separate materials so the roof stays dark
    walls = MeshBuilder("Buildings", M["building"])
    roofs = MeshBuilder("Roofs", M["roof"])
    for b in d["buildings"]:
        walls.poly(b["poly"], z=0.0, height=b["h"])
        roofs.poly(b["poly"], z=b["h"] + 0.02)
    walls.finish(); roofs.finish()

    # light poles: lot poles are 9 m twin-heads, street lamps 8 m cobra heads
    metal = MeshBuilder("LightPoles", M["metal"])
    glow = MeshBuilder("LampHeads", M["glow"])
    for x, y in d["poles"]:
        metal.cylinder((x, y, 4.5), 0.12, 9.0, seg=8)
        metal.box((x, y, 0.3), (0.6, 0.6, 0.6))  # concrete-ish base
        for sgn in (-1, 1):
            metal.box((x + sgn * 0.7, y, 8.95), (1.4, 0.12, 0.12))
            glow.box((x + sgn * 1.25, y, 8.82), (0.7, 0.4, 0.12))
    for x, y in d["streetLamps"]:
        metal.cylinder((x, y, 4.0), 0.1, 8.0, seg=8)
        glow.box((x, y + 0.8, 7.9), (0.4, 1.0, 0.15))
    metal.finish(); glow.finish()

    out = os.path.join(OUT, f"{d['id']}.glb")
    export(out)


def offset_line(line, off):
    out = []
    for i, (x, y) in enumerate(line):
        a = line[max(i - 1, 0)]
        b = line[min(i + 1, len(line) - 1)]
        dx, dy = b[0] - a[0], b[1] - a[1]
        L = math.hypot(dx, dy) or 1
        out.append((x - dy / L * off, y + dx / L * off))
    return out


# ---------------------------------------------------------------- cars
def build_car(kind):
    """Low-poly car, front = +X, origin on the ground at its centre."""
    reset()
    paint = mat("Paint", (0.6, 0.6, 0.62), 0.35, 0.6)
    glass = mat("Glass", (0.03, 0.04, 0.05), 0.1, 0.2)
    tire = mat("Tire", (0.03, 0.03, 0.03), 0.9)
    rim = mat("Rim", (0.55, 0.55, 0.57), 0.3, 0.9)
    head = mat("Headlight", (1, 1, 0.95), 0.2, emit=(1, 0.95, 0.85), strength=4)
    tail = mat("Taillight", (0.6, 0.02, 0.02), 0.3, emit=(1, 0.05, 0.03), strength=3)

    if kind == "suv":
        L, W, body_h, clear, cab_h, cab_len, cab_off, wheel_r = 4.8, 1.95, 0.85, 0.32, 0.75, 2.9, -0.25, 0.4
    else:
        L, W, body_h, clear, cab_h, cab_len, cab_off, wheel_r = 4.6, 1.82, 0.62, 0.22, 0.58, 2.4, -0.15, 0.34

    body = MeshBuilder("Body", paint)
    bm = body.bm
    # body: box with a sloped hood/trunk nose made from a side profile
    z0, z1 = clear, clear + body_h
    prof = [(-L / 2, z0 + 0.05), (L / 2, z0 + 0.05), (L / 2, z1 - 0.2), (L / 2 - 0.5, z1), (-L / 2 + 0.3, z1), (-L / 2, z1 - 0.12)]
    left = [bm.verts.new((x, -W / 2, z)) for x, z in prof]
    right = [bm.verts.new((x, W / 2, z)) for x, z in prof]
    bm.faces.new(left)
    bm.faces.new(list(reversed(right)))
    n = len(prof)
    for i in range(n):
        j = (i + 1) % n
        bm.faces.new([left[i], left[j], right[j], right[i]])
    body.finish(smooth=False)

    cab = MeshBuilder("Cabin", glass)
    cb = cab.bm
    c0 = cab_off
    bot = [(c0 - cab_len / 2, -W / 2 + 0.08), (c0 + cab_len / 2, -W / 2 + 0.08), (c0 + cab_len / 2, W / 2 - 0.08), (c0 - cab_len / 2, W / 2 - 0.08)]
    inset_f, inset_r, inset_s = 0.65 if kind != "suv" else 0.35, 0.45 if kind != "suv" else 0.1, 0.12
    top = [(c0 - cab_len / 2 + inset_r, -W / 2 + 0.08 + inset_s), (c0 + cab_len / 2 - inset_f, -W / 2 + 0.08 + inset_s),
           (c0 + cab_len / 2 - inset_f, W / 2 - 0.08 - inset_s), (c0 - cab_len / 2 + inset_r, W / 2 - 0.08 - inset_s)]
    vb = [cb.verts.new((x, y, z1)) for x, y in bot]
    vt = [cb.verts.new((x, y, z1 + cab_h)) for x, y in top]
    for i in range(4):
        j = (i + 1) % 4
        cb.faces.new([vb[i], vb[j], vt[j], vt[i]])
    cab.finish()
    roof = MeshBuilder("Roof", paint)
    roof.poly(top, z=z1 + cab_h + 0.001, height=0.05)
    roof.finish()

    wheels = MeshBuilder("Tires", tire)
    rims = MeshBuilder("Rims", rim)
    wb = L * 0.31
    for x in (-wb, wb):
        for y in (-W / 2 + 0.12, W / 2 - 0.12):
            wheels.cylinder((x, y, wheel_r), wheel_r, 0.26, seg=14, axis="y")
            rims.cylinder((x, y + (0.135 if y > 0 else -0.135), wheel_r), wheel_r * 0.6, 0.02, seg=10, axis="y")
    wheels.finish(); rims.finish()

    hl = MeshBuilder("Headlights", head)
    tl = MeshBuilder("Taillights", tail)
    for y in (-W / 2 + 0.3, W / 2 - 0.3):
        hl.box((L / 2 + 0.005, y, z1 - 0.28), (0.02, 0.38, 0.12))
        tl.box((-L / 2 - 0.005, y, z1 - 0.22), (0.02, 0.4, 0.12))
    hl.finish(); tl.finish()
    export(os.path.join(OUT, f"car_{kind}.glb"))


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ids = argv or [f[:-5] for f in sorted(os.listdir(DATA)) if f.endswith(".json")]
    for i in ids:
        build_spot(os.path.join(DATA, f"{i}.json"))
    if not argv:
        build_car("sedan")
        build_car("suv")
