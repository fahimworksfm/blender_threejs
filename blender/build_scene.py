"""Build the hangout-spot scenes in Blender and export them as GLB for Three.js.

Reads  public/data/<id>.json   (made by scripts/fetch-data.mjs)
Writes public/models/<id>.glb        ground + rooftops UV-mapped to the aerial photo, buildings,
                                     light poles, street lamps
       public/models/car_sedan.glb, car_suv.glb
       public/models/tree_bare.glb, tree_leafy.glb

Run with Blender:          blender -b -P blender/build_scene.py
or with the bpy module:    python blender/build_scene.py          (pip install bpy)
Optional: -- big           to build only one spot

Coordinates: data is metres, x = east, y = north. Blender is Z-up; the glTF exporter
turns that into Three.js Y-up (x, y, z) -> (x, z, -y).

The aerial photo itself is not embedded: the web app picks a 2k or 4k copy per device and
puts it on every material whose name is "Aerial" or "Roof" (both are UV-mapped to it here).
Other material names the app looks for: "Building" (facade shader), "LampGlow" (night
lights), "Paint" (recoloured per person), "Glass", "Leaves", "Bark".
"""
import bpy, bmesh, json, math, os, sys, random

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DATA = os.path.join(ROOT, "public", "data")
OUT = os.path.join(ROOT, "public", "models")
os.makedirs(OUT, exist_ok=True)


# ---------------------------------------------------------------- helpers
def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def mat(name, color, rough=0.8, metal=0.0, emit=None, strength=1.0):
    m = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes.get("Principled BSDF")
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    if emit:
        b.inputs["Emission Color"].default_value = (*emit, 1)
        b.inputs["Emission Strength"].default_value = strength
    return m


def signed_area(pts):
    return sum(pts[i - 1][0] * pts[i][1] - pts[i][0] * pts[i - 1][1] for i in range(len(pts))) / 2


class MeshBuilder:
    """Accumulates geometry for one object so the GLB stays light. Optional per-face materials."""

    def __init__(self, name, *materials):
        self.name, self.materials = name, list(materials)
        self.bm = bmesh.new()
        self.uv = self.bm.loops.layers.uv.new("UVMap")
        self.uv_fn = None  # (x, y, z) -> (u, v), used for faces made while it is set
        self.col = None    # optional per-face colour layer (building facade tints)
        self.color = (1, 1, 1, 1)

    def _face(self, verts, mi=0):
        try:
            f = self.bm.faces.new(verts)
        except ValueError:
            return None
        f.material_index = mi
        if self.col is not None:
            for loop in f.loops:
                loop[self.col] = self.color
        if self.uv_fn:
            for loop in f.loops:
                loop[self.uv].uv = self.uv_fn(*loop.vert.co)
        return f

    def use_colors(self):
        self.col = self.bm.loops.layers.color.new("Col")

    def poly(self, pts, z=0.0, height=0.0, mi=0, top_mi=None, top_color=None):
        """Flat polygon at z, optionally extruded into walls (mi) with a top (top_mi)."""
        if len(pts) < 3:
            return
        if signed_area(pts) < 0:
            pts = list(reversed(pts))
        if height <= 0:
            self._face([self.bm.verts.new((x, y, z)) for x, y in pts], mi)
            return
        bot = [self.bm.verts.new((x, y, z)) for x, y in pts]
        top = [self.bm.verts.new((x, y, z + height)) for x, y in pts]
        n = len(pts)
        for i in range(n):
            j = (i + 1) % n
            self._face([bot[i], bot[j], top[j], top[i]], mi)
        wall = self.color
        if top_color:
            self.color = top_color
        self._face(top, mi if top_mi is None else top_mi)
        self.color = wall

    def quad(self, a, b, c, d, mi=0):
        return self._face([self.bm.verts.new(p) for p in (a, b, c, d)], mi)

    def box(self, center, size, rot_z=0.0, mi=0):
        cx, cy, cz = center
        sx, sy, sz = (s / 2 for s in size)
        c, s = math.cos(rot_z), math.sin(rot_z)
        P = lambda u, v, w: (cx + u * c - v * s, cy + u * s + v * c, cz + w)
        v = [self.bm.verts.new(P(u, vv, w)) for u in (-sx, sx) for vv in (-sy, sy) for w in (-sz, sz)]
        for idx in ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)):
            self._face([v[i] for i in idx], mi)

    def tube(self, a, b, r0, r1, seg=8, mi=0, caps=True):
        """Tapered cylinder between two 3D points (poles, trunks, branches)."""
        ax, ay, az = a
        d = [b[i] - a[i] for i in range(3)]
        L = math.sqrt(sum(x * x for x in d)) or 1e-6
        w = [x / L for x in d]
        # any vector not parallel to w
        t = (1, 0, 0) if abs(w[0]) < 0.9 else (0, 1, 0)
        u = cross(w, t); un = norm(u); u = [x / un for x in u]
        v = cross(w, u)
        rings = []
        for (px, py, pz), r in ((a, r0), (b, r1)):
            rings.append([self.bm.verts.new((px + r * (math.cos(2 * math.pi * k / seg) * u[0] + math.sin(2 * math.pi * k / seg) * v[0]),
                                             py + r * (math.cos(2 * math.pi * k / seg) * u[1] + math.sin(2 * math.pi * k / seg) * v[1]),
                                             pz + r * (math.cos(2 * math.pi * k / seg) * u[2] + math.sin(2 * math.pi * k / seg) * v[2])))
                          for k in range(seg)])
        for k in range(seg):
            j = (k + 1) % seg
            self._face([rings[0][k], rings[0][j], rings[1][j], rings[1][k]], mi)
        if caps:
            self._face(list(reversed(rings[0])), mi)
            self._face(rings[1], mi)

    def blob(self, center, radius, squash=1.0, mi=0, seed=0, subdiv=2):
        """Lumpy sphere (tree crowns)."""
        rnd = random.Random(seed)
        tmp = bmesh.new()
        bmesh.ops.create_icosphere(tmp, subdivisions=subdiv, radius=radius)
        vmap = {}
        for vert in tmp.verts:
            x, y, z = vert.co
            k = 1 + rnd.uniform(-0.18, 0.18)
            vmap[vert] = self.bm.verts.new((center[0] + x * k, center[1] + y * k, center[2] + z * k * squash))
        for f in tmp.faces:
            self._face([vmap[v] for v in f.verts], mi)
        tmp.free()

    def finish(self, smooth=False, bevel=0.0, bevel_segments=2, auto_smooth=False):
        if not self.bm.verts:
            self.bm.free()
            return None
        me = bpy.data.meshes.new(self.name)
        bmesh.ops.recalc_face_normals(self.bm, faces=self.bm.faces)
        self.bm.to_mesh(me)
        self.bm.free()
        if me.color_attributes:
            # make our colour layer the one the glTF exporter writes as COLOR_0
            me.color_attributes.active_color_index = 0
            me.color_attributes.render_color_index = 0
        for m in self.materials:
            me.materials.append(m)
        ob = bpy.data.objects.new(self.name, me)
        bpy.context.scene.collection.objects.link(ob)
        if smooth:
            me.shade_smooth()
        if bevel:
            mod = ob.modifiers.new("Bevel", "BEVEL")
            mod.width = bevel
            mod.segments = bevel_segments
            mod.limit_method = "ANGLE"
            mod.harden_normals = True
            me.shade_smooth()
        if auto_smooth:
            ob.modifiers.new("WN", "WEIGHTED_NORMAL").keep_sharp = True
        return ob


def cross(a, b):
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def norm(a):
    return math.sqrt(sum(x * x for x in a)) or 1e-9


def export(path):
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", export_apply=True, export_yup=True,
        export_materials="EXPORT", export_cameras=False, export_lights=False,
        export_vertex_color="ACTIVE",
    )
    print("wrote", os.path.relpath(path, ROOT), f"{os.path.getsize(path) / 1024:.0f} KB")


# ---------------------------------------------------------------- aerial photo clean-up
def clean_aerial(d):
    """Paint the cars that were parked when the photo was flown out of the lot's stalls.

    Each stall is refilled with asphalt sampled from the aisle in front of it (its colour and
    grain), feathered into the surroundings so the painted stall lines stay. Writes the 4k
    desktop copy and a 2k phone copy to public/textures/.
    """
    import numpy as np
    I = d["imagery"]
    src = os.path.join(ROOT, "imagery", f"{d['id']}-4k.jpg")
    if not os.path.exists(src):
        print("  no raw photo in imagery/, run npm run fetch-data first")
        return
    img = bpy.data.images.load(src)
    W, H = img.size
    px = np.empty(W * H * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(H, W, 4)  # row 0 = south edge (Blender images start bottom-left)
    mx = W / (I["x1"] - I["x0"])
    my = H / (I["y1"] - I["y0"])

    def box(a, r):
        """box blur of radius r (pixels) along both axes, via cumulative sums"""
        for ax in (0, 1):
            a = np.moveaxis(a, ax, 0)
            c = np.cumsum(np.pad(a, [(r + 1, r)] + [(0, 0)] * (a.ndim - 1), mode="edge"), axis=0)
            a = np.moveaxis((c[2 * r + 1:] - c[:-2 * r - 1]) / (2 * r + 1), 0, ax)
        return a

    def blur(a, r):  # three box passes ~ gaussian
        for _ in range(3):
            a = box(a, max(1, r // 2))
        return a

    # work on the lot's bounding box (plus a margin) only
    poly = d["lot"]["poly"]
    xs = [p[0] for p in poly]; ys = [p[1] for p in poly]
    i0 = max(0, int((min(xs) - 12 - I["x0"]) * mx)); i1 = min(W, int((max(xs) + 12 - I["x0"]) * mx))
    j0 = max(0, int((min(ys) - 12 - I["y0"]) * my)); j1 = min(H, int((max(ys) + 12 - I["y0"]) * my))
    img = px[j0:j1, i0:i1, :3].astype(np.float32)
    h, w = img.shape[:2]
    # inside the lot polygon (even-odd rule), grown ~0.8 m so cars on the edge are caught
    jj, ii = np.mgrid[0:h, 0:w]
    X = I["x0"] + (ii + i0 + 0.5) / mx
    Y = I["y0"] + (jj + j0 + 0.5) / my
    inside = np.zeros((h, w), bool)
    for k in range(len(poly)):
        (xa, ya), (xb, yb) = poly[k], poly[(k + 1) % len(poly)]
        if ya == yb:
            continue
        hit = ((ya > Y) != (yb > Y)) & (X < xa + (Y - ya) * (xb - xa) / (yb - ya))
        inside ^= hit
    lot_only = inside.copy()
    inside = box(inside.astype(np.float32), 7) > 0

    lum = img.mean(axis=2)
    sat = img.max(axis=2) - img.min(axis=2)
    # the asphalt's own brightness, estimated twice (second time ignoring the first guess at cars)
    bg = blur(lum, 40)
    for _ in range(2):
        odd = (np.abs(lum - bg) > 0.075) | (sat > 0.11)
        keep = (~odd).astype(np.float32)
        bg = blur(lum * keep, 40) / np.maximum(blur(keep, 40), 1e-3)
    odd = ((np.abs(lum - bg) > 0.075) | (sat > 0.11)) & inside
    # drop thin things (painted lines, cracks): an opening with a 5 px (~0.6 m) square
    core = box(odd.astype(np.float32), 2) > 0.999
    car = box(core.astype(np.float32), 6) > 0  # grow back past the edges, shadows included
    # but leave building shadows alone: big areas that are dark almost everywhere
    dark = (lum < bg - 0.075).astype(np.float32)
    mean = box(lum, 16)
    smooth = (box(lum * lum, 16) - mean * mean) < 0.0025  # shadows are flat; rows of cars are busy
    big_shadow = box((box(dark, 16) > 0.8) & smooth, 8) > 0
    # and rooftops the lot outline brushes against: big areas that are bright almost everywhere
    bright = (lum > bg + 0.12).astype(np.float32)
    big_roof = box(box(bright, 16) > 0.7, 10) > 0
    car &= inside & ~big_shadow & ~big_roof
    # fill only from the lot's own asphalt (never from rooftops or sidewalks next to it)
    known = (~car & lot_only).astype(np.float32)

    # fill: normalised blur from the surrounding asphalt, finest scale that has support
    fill = np.zeros_like(img)
    have = np.zeros((h, w), bool)
    for r in (8, 18, 40, 90):
        wsum = blur(known, r)
        est = blur(img * known[..., None], r) / np.maximum(wsum, 1e-4)[..., None]
        ok = (wsum > 0.25) & ~have
        fill[ok] = est[ok]
        have |= ok
    fill[~have] = img[~have]  # nowhere to borrow from: leave the photo as it was
    # grain: real asphalt texture (pixel minus its local mean), copied from random clean spots
    rng = np.random.default_rng(7)
    resid = img - blur(img, 3)
    pool = resid[(known > 0) & inside]
    if len(pool):
        fill += pool[rng.integers(0, len(pool), size=(h, w))] * 0.9
    m = blur((car & have).astype(np.float32), 2)[..., None]
    px[j0:j1, i0:i1, :3] = img * (1 - m) + fill * m
    print(f"  painted out {car.mean() * 100:.0f}% of the lot area (parked cars)")

    out = bpy.data.images.new(d["id"] + "_clean", W, H)
    out.pixels.foreach_set(px.ravel())
    scene = bpy.context.scene
    scene.view_settings.view_transform = "Standard"
    scene.render.image_settings.file_format = "JPEG"
    os.makedirs(os.path.join(ROOT, "public", "textures"), exist_ok=True)
    for tag, size, quality in (("4k", 4096, 82), ("2k", 2048, 85)):
        if size != W:
            out.scale(size, size)
        scene.render.image_settings.quality = quality
        path = os.path.join(ROOT, "public", "textures", f"{d['id']}-{tag}.jpg")
        out.save_render(path, scene=scene)
        print("wrote", os.path.relpath(path, ROOT), f"{os.path.getsize(path) / 1024:.0f} KB")


# ---------------------------------------------------------------- the spot
def build_spot(path):
    reset()
    d = json.load(open(path))
    I = d["imagery"]
    aerial = mat("Aerial", (1, 1, 1), 0.92)
    roof = mat("Roof", (1, 1, 1), 0.85)
    building = mat("Building", (0.5, 0.45, 0.4), 0.88)
    far = mat("FarGround", (0.11, 0.11, 0.115), 0.95)
    metal = mat("PoleMetal", (0.32, 0.33, 0.34), 0.45, 0.85)
    concrete = mat("Concrete", (0.55, 0.54, 0.5), 0.9)
    glow = mat("LampGlow", (1.0, 0.95, 0.85), 0.3, emit=(1.0, 0.86, 0.66), strength=6.0)
    housing = mat("LampHousing", (0.12, 0.12, 0.13), 0.5, 0.6)

    # UVs straight from the photo's footprint, so ground and roofs line up with it
    uv_of = lambda x, y, z: ((x - I["x0"]) / (I["x1"] - I["x0"]), (y - I["y0"]) / (I["y1"] - I["y0"]))

    g = MeshBuilder("AerialGround", aerial)
    g.uv_fn = uv_of
    # a 12 x 12 grid rather than one quad: better precision for lighting and fog on phones
    n = 12
    xs = [I["x0"] + (I["x1"] - I["x0"]) * i / n for i in range(n + 1)]
    ys = [I["y0"] + (I["y1"] - I["y0"]) * i / n for i in range(n + 1)]
    for i in range(n):
        for j in range(n):
            g.quad((xs[i], ys[j], 0), (xs[i + 1], ys[j], 0), (xs[i + 1], ys[j + 1], 0), (xs[i], ys[j + 1], 0))
    g.finish()

    # beyond the photo: plain ground out to the horizon (hidden by fog)
    f = MeshBuilder("FarGround", far)
    R = 1500
    outer = [(-R, -R), (R, -R), (R, R), (-R, R)]
    inner = [(I["x0"], I["y0"]), (I["x1"], I["y0"]), (I["x1"], I["y1"]), (I["x0"], I["y1"])]
    for k in range(4):
        a, b = outer[k], outer[(k + 1) % 4]
        c, e = inner[(k + 1) % 4], inner[k]
        f.quad((*a, -0.02), (*b, -0.02), (*c, -0.02), (*e, -0.02))
    f.finish()

    # buildings: walls use the facade shader, roofs show the real rooftop from the photo
    b = MeshBuilder("Buildings", building, roof)
    b.uv_fn = uv_of
    b.use_colors()
    # facade tints typical of these Queens blocks (linear RGB): red & tan brick, beige & grey stucco
    homes = [(0.36, 0.13, 0.08), (0.42, 0.18, 0.1), (0.5, 0.32, 0.2), (0.55, 0.45, 0.33), (0.28, 0.1, 0.07), (0.6, 0.55, 0.45)]
    shops = [(0.62, 0.58, 0.5), (0.5, 0.5, 0.48), (0.7, 0.64, 0.52), (0.45, 0.4, 0.36)]
    for bd in d["buildings"]:
        retail = bd.get("kind") in ("retail", "commercial", "supermarket") or bool(bd.get("name"))
        pal = shops if retail else homes
        b.color = (*pal[bd["id"] % len(pal)], 1.0 if not retail else 0.5)  # alpha 0.5 marks shops for the shader
        b.poly(bd["poly"], z=0.0, height=bd["h"], mi=0, top_mi=1, top_color=(1, 1, 1, 1))
    b.finish()

    # lot light poles: concrete pier, tapered steel pole, two flat LED heads
    poles = MeshBuilder("LightPoles", metal, concrete, housing, glow)
    for x, y in d["poles"]:
        poles.tube((x, y, 0), (x, y, 0.75), 0.32, 0.3, seg=12, mi=1)
        poles.tube((x, y, 0.75), (x, y, 9.0), 0.11, 0.07, seg=10, mi=0)
        for sgn in (-1, 1):
            poles.tube((x, y, 8.85), (x + sgn * 1.1, y, 8.95), 0.045, 0.04, seg=6, mi=0)
            poles.box((x + sgn * 1.45, y, 8.95), (0.75, 0.38, 0.09), mi=2)
            poles.box((x + sgn * 1.45, y, 8.895), (0.68, 0.32, 0.02), mi=3)
    poles.finish(bevel=0.01, bevel_segments=1)

    # NYC street lamps: 8 m pole, curved mast arm, cobra head facing the street
    street = MeshBuilder("StreetLamps", metal, housing, glow)
    for x, y, ang in d["streetLamps"]:
        c, s = math.cos(ang), math.sin(ang)
        at = lambda r, z: (x + c * r, y + s * r, z)
        street.tube((x, y, 0), (x, y, 7.6), 0.12, 0.08, seg=10, mi=0)
        pts = [at(0, 7.6), at(0.6, 8.05), at(1.4, 8.2), at(2.1, 8.15)]
        for p0, p1 in zip(pts, pts[1:]):
            street.tube(p0, p1, 0.05, 0.045, seg=6, mi=0)
        street.box(at(2.45, 8.1), (0.75, 0.36, 0.18), rot_z=ang, mi=1)
        street.box(at(2.45, 8.0), (0.6, 0.3, 0.02), rot_z=ang, mi=2)
    street.finish()

    export(os.path.join(OUT, f"{d['id']}.glb"))


# ---------------------------------------------------------------- cars
def build_car(kind):
    """Low-poly but believable car, front = +X, origin on the ground at its centre."""
    reset()
    paint = mat("Paint", (0.6, 0.6, 0.62), 0.25, 0.5)
    glass = mat("Glass", (0.02, 0.025, 0.03), 0.05, 0.0)
    tire = mat("Tire", (0.025, 0.025, 0.025), 0.85)
    rim = mat("Rim", (0.62, 0.63, 0.65), 0.25, 1.0)
    plastic = mat("Plastic", (0.035, 0.035, 0.04), 0.6)
    plate = mat("Plate", (0.85, 0.82, 0.6), 0.6)
    head = mat("Headlight", (1, 1, 0.97), 0.1, emit=(1, 0.96, 0.88), strength=3)
    tail = mat("Taillight", (0.5, 0.02, 0.02), 0.2, emit=(1, 0.04, 0.03), strength=2)

    if kind == "suv":
        L, W, z0, z1, cab_h, wheel_r = 4.75, 1.92, 0.36, 1.12, 0.72, 0.39
        wind_f, wind_r, cab0, cab1 = 0.55, 0.12, -2.0, 1.05  # windshield / rear glass slope runs, cabin x range
        hood_drop = 0.08
    elif kind == "coupe":
        L, W, z0, z1, cab_h, wheel_r = 4.5, 1.84, 0.22, 0.8, 0.5, 0.34
        wind_f, wind_r, cab0, cab1 = 0.95, 0.95, -1.55, 0.55
        hood_drop = 0.12
    elif kind == "pickup":
        L, W, z0, z1, cab_h, wheel_r = 5.4, 1.98, 0.42, 1.2, 0.78, 0.4
        wind_f, wind_r, cab0, cab1 = 0.5, 0.06, -0.55, 1.15
        hood_drop = 0.06
    else:
        L, W, z0, z1, cab_h, wheel_r = 4.65, 1.82, 0.26, 0.86, 0.58, 0.33
        wind_f, wind_r, cab0, cab1 = 0.85, 0.6, -1.45, 0.85
        hood_drop = 0.1

    # ---- body shell: side profile extruded across the width, then bevelled round
    body = MeshBuilder("Body", paint)
    bm = body.bm
    prof = [(-L / 2 + 0.05, z0 + 0.12), (L / 2 - 0.05, z0 + 0.12), (L / 2, z0 + 0.3), (L / 2, z1 - 0.18),
            (L / 2 - 0.35, z1 - hood_drop * 0.5), (cab1, z1), (cab0, z1), (-L / 2 + 0.1, z1 - 0.04), (-L / 2, z1 - 0.25), (-L / 2, z0 + 0.3)]
    hw = W / 2
    left = [bm.verts.new((x, -hw, z)) for x, z in prof]
    right = [bm.verts.new((x, hw, z)) for x, z in prof]
    bm.faces.new(left)
    bm.faces.new(list(reversed(right)))
    for i in range(len(prof)):
        j = (i + 1) % len(prof)
        bm.faces.new([left[i], left[j], right[j], right[i]])
    body.finish(bevel=0.09, bevel_segments=3)

    # ---- cabin (greenhouse): painted frame with glass panels set into each face
    cab = MeshBuilder("Cabin", paint, glass)
    inset_y = 0.1
    top_y = hw - inset_y - 0.14
    bot = [(cab0, -hw + inset_y), (cab1, -hw + inset_y), (cab1, hw - inset_y), (cab0, hw - inset_y)]
    top = [(cab0 + wind_r, -top_y), (cab1 - wind_f, -top_y), (cab1 - wind_f, top_y), (cab0 + wind_r, top_y)]
    zb, zt = z1, z1 + cab_h
    vb = [(x, y, zb) for x, y in bot]
    vt = [(x, y, zt) for x, y in top]
    faces = []
    for i in range(4):
        j = (i + 1) % 4
        faces.append([vb[i], vb[j], vt[j], vt[i]])
    for fpts in faces:
        cab.quad(*fpts, mi=0)
    cab.quad(*vt, mi=0)  # roof
    # glass: each face shrunk toward its centre and nudged outward; side faces get a B-pillar
    for k, fpts in enumerate(faces):
        cx = [sum(p[i] for p in fpts) / 4 for i in range(3)]
        e1 = [fpts[1][i] - fpts[0][i] for i in range(3)]
        e2 = [fpts[3][i] - fpts[0][i] for i in range(3)]
        n = cross(e1, e2); nn = norm(n); n = [x / nn for x in n]
        if n[0] * (cx[0] - (cab0 + cab1) / 2) + n[1] * cx[1] < 0:
            n = [-x for x in n]
        lerp = lambda a, b, t: [a[i] + (b[i] - a[i]) * t for i in range(3)]
        def panel(t0, t1, s=0.1):
            a = lerp(fpts[0], fpts[1], t0); b = lerp(fpts[0], fpts[1], t1)
            c = lerp(fpts[3], fpts[2], t1); d = lerp(fpts[3], fpts[2], t0)
            q = [lerp(p, cx, 0) for p in (a, b, c, d)]
            # shrink vertically a bit (window frame), push 1 cm out
            mid = [sum(p[i] for p in q) / 4 for i in range(3)]
            q = [[mid[i] + (p[i] - mid[i]) * (1 - s) + n[i] * 0.012 for i in range(3)] for p in q]
            cab.quad(*q, mi=1)
        side = k in (0, 2)
        if side and kind in ("coupe", "pickup"):
            panel(0.05, 0.95)  # two doors: one long side window
        elif side:
            panel(0.04, 0.47); panel(0.53, 0.96)
        else:
            panel(0.03, 0.97, 0.08)
    cab.finish(bevel=0.03, bevel_segments=2)

    # ---- wheels: tyre + rim with 5 spokes, and dark wheel wells on the body sides
    wheels = MeshBuilder("Wheels", tire, rim, plastic)
    wb = L * 0.31
    for x in (-wb, wb):
        for sgn in (-1, 1):
            y = sgn * (hw - 0.13)
            wheels.tube((x, y - 0.12, wheel_r), (x, y + 0.12, wheel_r), wheel_r, wheel_r, seg=18, mi=0)
            ry = y + sgn * 0.125
            wheels.tube((x, ry, wheel_r), (x, ry + sgn * 0.01, wheel_r), wheel_r * 0.62, wheel_r * 0.62, seg=14, mi=1)
            for s in range(5):
                a = 2 * math.pi * s / 5
                wheels.tube((x, ry + sgn * 0.012, wheel_r), (x + math.cos(a) * wheel_r * 0.6, ry + sgn * 0.012, wheel_r + math.sin(a) * wheel_r * 0.6), 0.03, 0.022, seg=4, mi=1, caps=False)
            # wheel well: a dark half-ring just proud of the body side
            arch = []
            for s in range(9):
                a = math.pi * s / 8
                arch.append((x + math.cos(a) * (wheel_r + 0.07), sgn * (hw + 0.012), wheel_r + math.sin(a) * (wheel_r + 0.07)))
            for p0, p1 in zip(arch, arch[1:]):
                wheels.tube(p0, p1, 0.035, 0.035, seg=4, mi=2, caps=False)
    wheels.finish(smooth=True)

    # ---- trim: bumpers, grille, lights, mirrors, plates
    trim = MeshBuilder("Trim", plastic, head, tail, plate, paint)
    trim.box((L / 2 + 0.02, 0, z0 + 0.2), (0.1, W - 0.1, 0.2), mi=0)            # front bumper
    trim.box((-L / 2 - 0.02, 0, z0 + 0.2), (0.1, W - 0.1, 0.2), mi=0)           # rear bumper
    trim.box((L / 2 + 0.005, 0, z1 - 0.3), (0.04, W * 0.42, 0.16), mi=0)        # grille
    for sgn in (-1, 1):
        trim.box((L / 2 + 0.008, sgn * (hw - 0.3), z1 - 0.26), (0.04, 0.36, 0.11), mi=1)
        trim.box((-L / 2 - 0.008, sgn * (hw - 0.26), z1 - 0.3), (0.04, 0.38, 0.12), mi=2)
        trim.box((cab1 - 0.2, sgn * (hw + 0.03), z1 + 0.07), (0.14, 0.14, 0.1), mi=4)  # mirror
    trim.box((L / 2 + 0.07, 0, z0 + 0.22), (0.01, 0.48, 0.13), mi=3)
    trim.box((-L / 2 - 0.07, 0, z1 - 0.42), (0.01, 0.48, 0.13), mi=3)
    if kind == "pickup":
        # open bed behind the cab: dark liner floor sunk into the body top, with a tailgate lip
        bx0, bx1 = -L / 2 + 0.12, cab0 - 0.08
        trim.box(((bx0 + bx1) / 2, 0, z1 - 0.01), (bx1 - bx0, W - 0.22, 0.04), mi=0)
        trim.box((bx1 - 0.02, 0, z1 + 0.05), (0.05, W - 0.2, 0.1), mi=4)  # cab-side bed wall
    trim.finish(bevel=0.015, bevel_segments=1)
    export(os.path.join(OUT, f"car_{kind}.glb"))


def build_bike():
    """Motorcycle, front = +X, origin on the ground at its centre."""
    reset()
    paint = mat("Paint", (0.6, 0.6, 0.62), 0.25, 0.5)
    tire = mat("Tire", (0.025, 0.025, 0.025), 0.85)
    metal = mat("Rim", (0.62, 0.63, 0.65), 0.25, 1.0)
    plastic = mat("Plastic", (0.035, 0.035, 0.04), 0.6)
    plate = mat("Plate", (0.85, 0.82, 0.6), 0.6)
    head = mat("Headlight", (1, 1, 0.97), 0.1, emit=(1, 0.96, 0.88), strength=3)
    tail = mat("Taillight", (0.5, 0.02, 0.02), 0.2, emit=(1, 0.04, 0.03), strength=2)
    r = 0.32
    wb = 0.72
    w = MeshBuilder("Wheels", tire, metal)
    for x in (-wb, wb):
        w.tube((x, -0.07, r), (x, 0.07, r), r, r, seg=20, mi=0)
        w.tube((x, -0.075, r), (x, 0.075, r), r * 0.55, r * 0.55, seg=14, mi=1)
    w.finish(smooth=True)
    f = MeshBuilder("Frame", metal, plastic, paint, head, tail, plate)
    f.tube((wb, 0, r), (wb - 0.28, 0, 1.0), 0.03, 0.03, mi=0)          # fork
    f.tube((wb - 0.28, -0.36, 1.05), (wb - 0.28, 0.36, 1.05), 0.016, 0.016, mi=0)  # handlebar
    f.tube((-wb, 0, r), (-0.1, 0, 0.55), 0.03, 0.03, mi=0)              # swingarm
    f.tube((-0.1, 0, 0.55), (wb - 0.3, 0, 0.95), 0.04, 0.04, mi=0)      # frame
    f.box((0.0, 0, 0.45), (0.5, 0.26, 0.28), mi=1)                       # engine
    f.blob((0.28, 0, 0.9), 0.24, squash=0.6, mi=2, seed=3, subdiv=2)     # tank
    f.box((-0.3, 0, 0.86), (0.6, 0.26, 0.09), mi=1)                      # seat
    f.box((-0.68, 0, 0.82), (0.36, 0.2, 0.06), mi=2)                     # tail
    f.box((wb - 0.22, 0, 0.98), (0.08, 0.16, 0.12), mi=3)                # headlight
    f.box((-0.87, 0, 0.8), (0.03, 0.12, 0.05), mi=4)                     # taillight
    f.box((-0.88, 0, 0.66), (0.01, 0.2, 0.12), mi=5)                     # plate
    f.tube((-0.15, 0.12, 0.35), (-0.8, 0.14, 0.42), 0.04, 0.035, mi=0)   # exhaust
    f.finish(smooth=True)
    export(os.path.join(OUT, "car_bike.glb"))


# ---------------------------------------------------------------- trees
def build_tree(kind):
    """Street tree about 10 m tall (scaled per tree by trunk diameter in the app)."""
    reset()
    bark = mat("Bark", (0.16, 0.13, 0.11), 0.95)
    leaves = mat("Leaves", (0.11, 0.2, 0.07), 0.8)
    t = MeshBuilder("Tree", bark, leaves)
    rnd = random.Random(7)

    def branch(p, direction, length, radius, depth):
        end = [p[i] + direction[i] * length for i in range(3)]
        t.tube(p, end, radius, radius * 0.68, seg=6 if depth < 2 else 4, mi=0, caps=False)
        if depth >= (4 if kind == "bare" else 3):
            if kind == "leafy":
                t.blob(end, 1.5 + rnd.random() * 0.8, squash=0.8, mi=1, seed=rnd.randint(0, 9999), subdiv=1)
            return
        kids = 3 if depth < 3 else 2
        for k in range(kids):
            yaw = rnd.uniform(0, 2 * math.pi) if depth else 2 * math.pi * k / kids + rnd.uniform(-0.3, 0.3)
            tilt = rnd.uniform(0.6, 1.05)
            dx, dy, dz = direction
            nd = [dx * 0.5 + math.cos(yaw) * math.sin(tilt), dy * 0.5 + math.sin(yaw) * math.sin(tilt), dz * 0.6 + math.cos(tilt)]
            nn = norm(nd)
            branch(end, [x / nn for x in nd], length * rnd.uniform(0.62, 0.78), radius * 0.62, depth + 1)

    t.tube((0, 0, 0), (0, 0, 3.2), 0.2, 0.16, seg=8, mi=0)
    branch((0, 0, 3.2), (0, 0, 1), 2.4, 0.16, 0)
    t.finish(smooth=True)
    export(os.path.join(OUT, f"tree_{kind}.glb"))


if __name__ == "__main__":
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ids = argv or [f[:-5] for f in sorted(os.listdir(DATA)) if f.endswith(".json")]
    for i in ids:
        build_spot(os.path.join(DATA, f"{i}.json"))
        clean_aerial(json.load(open(os.path.join(DATA, f"{i}.json"))))
    if not argv:
        build_car("sedan")
        build_car("suv")
        build_car("coupe")
        build_car("pickup")
        build_bike()
        build_tree("bare")
        build_tree("leafy")
