"""
Cloudscape "event world" -- reproducible Blender build (Blender 5.2).

WHAT THIS BUILDS
    A dark grassy plain beside a calm black lake with distant low hills, and a minimal
    open-air stage (dark steel truss, white tensile sails with poles and guy lines, DJ booth
    and figure, emissive lavender/ice light fixtures), plus one low-poly `Person`, a
    `PersonArmsUp` variant, a `CrowdArea` marker and 8 `Beam_###` empties. A three.js engine
    instances the crowd and draws the light beams itself.

OUTPUTS
    blender/Cloudscape-Event.blend      editable scene, incl. preview-only helpers
    assets/3d/cloudscape-event.glb      the engine asset (CloudscapeEvent hierarchy only)
    renders/event3d/preview-*.png       EEVEE previews (not part of the asset)

RE-RUN (from the repo root; idempotent, rebuilds from a factory-empty scene)
    "C:\\Program Files\\Blender Foundation\\Blender 5.2\\blender.exe" -b --factory-startup --python tools/build-event-world.py
    ... add `-- --no-render` to skip the previews, or `-- --verify` to only re-import the .glb
    into the fresh session and print node names / triangles / size / root position.

COORDINATE RULES
    * 1 unit = 100 m. Do not set a scene unit scale; the glTF export is in raw units.
    * Browser (three.js, y-up, camera looks -z) point (x, y, z)  ->  Blender (x, -z, y).
      The glTF exporter's default +Y-up conversion maps Blender (X, Y, Z) -> three.js
      (X, Z, -Y), so a Blender point lands in the browser exactly where it was planned.
    * Root empty `CloudscapeEvent` sits at the stage FRONT-CENTRE: browser (2.0, -6.0, -62.0)
      = Blender (2, 62, -6). Ground is at browser y = -6.0, i.e. local z = 0.
    * Everything below is authored in the root's LOCAL Blender frame ("stage-local"):
          X  = browser x - 2.0               (+x = right as seen from the crowd)
          Y  = -(browser z + 62.0)           (+Y = away from the crowd, behind the stage)
          Z  = browser y + 6.0               (up, ground = 0)
      In three.js a child's local position is therefore (X, Z, -Y).
      The stage faces browser +z (toward the canyon exit) = Blender -Y. The crowd is at -Y.
    * Never call remove_doubles/merge-by-distance here: the Person is ~0.002 units wide.

NODE NAMES THE ENGINE RELIES ON (all children of `CloudscapeEvent`)
    CloudscapeEvent   root empty; move/rotate this to relocate the whole venue.
    Ground, Hills     meshes. Ground is perfectly flat (local y = 0) within ~2.5 units of the
                      stage/crowd, then undulates up to +-0.03. Vertex colours (COLOR_0) tint
                      the grass; the material base colour is the dark green-grey multiplier.
    Lake              separate mesh, top surface at local y +0.002 (browser -5.998). The
                      engine replaces its material with a water shader. UVs are 0..1 planar.
    Person            standing figure, 1.8 m (0.018), origin at the feet, faces local Blender
                      +Y = three.js -Z, i.e. FACING THE STAGE. Template: hide it, instance it.
    PersonArmsUp      same figure with both arms raised (same origin / facing).
    CrowdArea         empty at the crowd centre with custom props width=0.5 (x), depth=0.4
                      (z), count=300. Crowd spans local X +-width/2 and local Y
                      -0.03 .. -0.43 (it starts 0.03 = 3 m in front of the stage edge).
    Beam_001..008     empties at each fixture. The beam direction is the empty's local -Z in
                      Blender, which after export is the node's local -Y axis in three.js
                      (apply the node quaternion to (0,-1,0)). For convenience the custom
                      property `dir` also stores that unit vector in the ROOT's three.js
                      frame. Props: color ("#B8A4F0" / "#A9D8E8"), length (units, reaches
                      the cloud base), width (cone half-angle in degrees), dir [x,y,z].
    Other meshes: Stage_Deck, Stage_Truss, Stage_Backdrop, Stage_Speakers, Sail_L, Sail_R
                  (double sided), Poles, GuyLines, Fixtures_Housing, Fixtures_Lavender,
                  Fixtures_Ice, DJ_Booth, DJ_Figure (linked copy of Person's mesh).
    Emissive materials export emissiveFactor + KHR_materials_emissive_strength.

NOT EXPORTED (preview only): cameras Preview_Reveal / Preview_Arrival / Preview_Stage, lights,
the world, the 300-person preview crowd, the translucent beam cones. They live in the
`Preview` collection and the export uses use_selection on the venue hierarchy only.
"""
import bpy
import bmesh
import math
import os
import random
import sys
import struct
import json
from mathutils import Vector, Matrix

HERE = os.path.dirname(os.path.abspath(__file__))
PROJ = os.path.dirname(HERE)
ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
V1 = "--v1" in ARGS      # v1 = detailed venue; writes NEW files, never touches the v0 outputs

if V1:
    BLEND_PATH = os.path.join(PROJ, "blender", "Cloudscape-Event-v1.blend")
    GLB_PATH = os.path.join(PROJ, "assets", "3d", "cloudscape-event-v1.glb")
    RENDER_DIR = os.path.join(PROJ, "renders", "event3d-v1")
else:
    BLEND_PATH = os.path.join(PROJ, "blender", "Cloudscape-Event.blend")
    GLB_PATH = os.path.join(PROJ, "assets", "3d", "cloudscape-event.glb")
    RENDER_DIR = os.path.join(PROJ, "renders", "event3d")

# --- the one place the browser <-> Blender mapping lives --------------------------------
STAGE_BROWSER = (2.0, -6.0, -62.0)           # stage front-centre in browser coordinates
GROUND_Y_BROWSER = -6.0


def browser_to_blender(x, y, z):
    """Absolute browser (x, y, z) -> absolute Blender (x, -z, y)."""
    return Vector((x, -z, y))


def browser_to_local(x, y, z):
    """Absolute browser point -> stage-local Blender coordinates (root frame)."""
    sx, sy, sz = STAGE_BROWSER
    return Vector((x - sx, -(z - sz), y - sy))


# =========================================================================================
# helpers
# =========================================================================================
def smoothstep(a, b, x):
    t = max(0.0, min(1.0, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)


def lerp(a, b, t):
    return a + (b - a) * t


class MB:
    """Tiny mesh builder: vertices, faces, optional per-vertex colours."""

    def __init__(self):
        self.v, self.f, self.c = [], [], []

    def vert(self, p, col=None):
        self.v.append((p[0], p[1], p[2]))
        if col is not None:
            self.c.append(col)
        return len(self.v) - 1

    def face(self, *idx):
        self.f.append(tuple(idx))


def frame(d):
    """Two unit vectors perpendicular to d."""
    d = Vector(d).normalized()
    a = Vector((0, 0, 1)) if abs(d.z) < 0.9 else Vector((1, 0, 0))
    u = d.cross(a).normalized()
    v = d.cross(u).normalized()
    return u, v


def obox(mb, p0, p1, t, tv=None):
    """Square-section prism from p0 to p1 with side t (closed, 8 verts)."""
    p0, p1 = Vector(p0), Vector(p1)
    u, v = frame(p1 - p0)
    tv = t if tv is None else tv
    base = len(mb.v)
    for p in (p0, p1):
        for su, sv in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            mb.vert(p + u * (su * t / 2) + v * (sv * tv / 2))
    for i in range(4):
        j = (i + 1) % 4
        mb.face(base + i, base + j, base + 4 + j, base + 4 + i)
    mb.face(base + 3, base + 2, base + 1, base)
    mb.face(base + 4, base + 5, base + 6, base + 7)


def aabox(mb, lo, hi):
    c = [(lo[0], lo[1], lo[2]), (hi[0], lo[1], lo[2]), (hi[0], hi[1], lo[2]), (lo[0], hi[1], lo[2]),
         (lo[0], lo[1], hi[2]), (hi[0], lo[1], hi[2]), (hi[0], hi[1], hi[2]), (lo[0], hi[1], hi[2])]
    b = len(mb.v)
    for p in c:
        mb.vert(p)
    for q in ((0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)):
        mb.face(*[b + i for i in q])


def ocyl(mb, p0, p1, r0, r1=None, seg=6):
    """Closed cylinder / cone frustum from p0 to p1."""
    p0, p1 = Vector(p0), Vector(p1)
    r1 = r0 if r1 is None else r1
    u, v = frame(p1 - p0)
    base = len(mb.v)
    for p, r in ((p0, r0), (p1, r1)):
        for k in range(seg):
            a = 2 * math.pi * k / seg
            mb.vert(p + (u * math.cos(a) + v * math.sin(a)) * r)
    for k in range(seg):
        j = (k + 1) % seg
        mb.face(base + k, base + j, base + seg + j, base + seg + k)
    mb.face(*[base + k for k in reversed(range(seg))])
    mb.face(*[base + seg + k for k in range(seg)])


def truss(mb, p0, p1, half=0.004, chord=0.0010, diag=0.0006, step=0.010, faces=(0, 2)):
    """Box truss between p0 and p1: 4 chords + zig-zag diagonals on the chosen faces."""
    p0, p1 = Vector(p0), Vector(p1)
    d = p1 - p0
    L = d.length
    d.normalize()
    u, v = frame(d)
    corners = [u * half + v * half, -u * half + v * half, -u * half - v * half, u * half - v * half]
    for c in corners:
        obox(mb, p0 + c, p1 + c, chord)
    n = max(1, round(L / step))
    for k in faces:
        ca, cb = corners[k], corners[(k + 1) % 4]
        for i in range(n):
            a = p0 + d * (L * i / n) + (ca if i % 2 == 0 else cb)
            b = p0 + d * (L * (i + 1) / n) + (cb if i % 2 == 0 else ca)
            obox(mb, a, b, diag)


def to_object(name, mb, mat, parent, closed=False, smooth=False, colors=None, uvs=None, collection=None):
    me = bpy.data.meshes.new(name)
    me.from_pydata(mb.v, [], mb.f)
    me.update()
    if closed:  # outward normals for every closed island
        bm = bmesh.new()
        bm.from_mesh(me)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
        bm.to_mesh(me)
        bm.free()
    if smooth:
        try:
            me.shade_smooth()
        except Exception:
            for p in me.polygons:
                p.use_smooth = True
    if mb.c:
        ca = me.color_attributes.new("Col", 'BYTE_COLOR', 'POINT')
        for i, col in enumerate(mb.c):
            ca.data[i].color = col
    if uvs:
        uv = me.uv_layers.new(name="UVMap")
        for li, loop in enumerate(me.loops):
            uv.data[li].uv = uvs[loop.vertex_index]
    if mat is not None:
        me.materials.append(mat)
    ob = bpy.data.objects.new(name, me)
    (collection or bpy.context.scene.collection).objects.link(ob)
    if parent is not None:
        ob.parent = parent
    return ob


def make_mat(name, base, metallic=0.0, rough=0.5, emit=None, strength=0.0, vcol=False, alpha=None):
    m = bpy.data.materials.new(name)
    try:
        m.use_nodes = True
    except Exception:
        pass
    nt = m.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*base, 1.0)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = rough
    if emit is not None:
        bsdf.inputs["Emission Color"].default_value = (*emit, 1.0)
        bsdf.inputs["Emission Strength"].default_value = strength
    if vcol:  # base colour factor x COLOR_0 (exports as baseColorFactor + COLOR_0)
        vc = nt.nodes.new("ShaderNodeVertexColor")
        vc.layer_name = "Col"
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = 'RGBA'
        mix.blend_type = 'MULTIPLY'
        mix.inputs["Factor"].default_value = 1.0
        mix.inputs["A"].default_value = (*base, 1.0)
        nt.links.new(vc.outputs["Color"], mix.inputs["B"])
        nt.links.new(mix.outputs["Result"], bsdf.inputs["Base Color"])
    m.use_backface_culling = False
    return m


def hexrgb(h):
    h = h.lstrip("#")
    c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in c]  # sRGB -> linear


def empty(name, parent, loc=(0, 0, 0), kind='PLAIN_AXES', size=0.01, collection=None):
    e = bpy.data.objects.new(name, None)
    e.empty_display_type = kind
    e.empty_display_size = size
    (collection or bpy.context.scene.collection).objects.link(e)
    e.parent = parent
    e.location = loc
    return e


# =========================================================================================
# terrain
# =========================================================================================
LAKE_C = (9.0, -1.0)          # stage-local centre (browser x ~ 11, z ~ -61)
LAKE_A, LAKE_B = 3.0, 10.0    # semi-axes -> 6 x 20 units
LAKE_TOP = 0.002              # water surface above ground level (browser y -5.998)


def lake_q(x, y):
    """Normalised distance to the wobbly lake outline: <1 inside, 1 on the shore."""
    dx, dy = (x - LAKE_C[0]) / LAKE_A, (y - LAKE_C[1]) / LAKE_B
    th = math.atan2(dy, dx)
    f = 1 + 0.12 * math.sin(2 * th + 0.6) + 0.07 * math.sin(3 * th + 2.0) + 0.04 * math.sin(5 * th + 1.0)
    if V1:   # more irregular shore: higher harmonics + a bay on the west side (toward the venue)
        f += 0.05 * math.sin(7 * th + 0.3) + 0.035 * math.sin(11 * th + 2.2) + 0.025 * math.sin(17 * th + 0.9)
        d = math.atan2(math.sin(th - 3.4), math.cos(th - 3.4))
        d2 = math.atan2(math.sin(th - 1.2), math.cos(th - 1.2))
        f += 0.20 * math.exp(-(d / 0.35) ** 2) - 0.10 * math.exp(-(d2 / 0.4) ** 2)
    return math.hypot(dx, dy) / f


def ground_h(x, y):
    und = (0.014 * math.sin(x * 0.11 + 1.3) * math.cos(y * 0.09 + 0.4)
           + 0.009 * math.sin(x * 0.23 + y * 0.17 + 2.0)
           + 0.007 * math.sin(y * 0.31 - x * 0.13))          # |und| <= 0.03
    und *= smoothstep(2.5, 14.0, math.hypot(x, y + 0.25))    # perfectly flat around the venue
    w = 1 - smoothstep(1.10, 1.9, lake_q(x, y))              # lake basin
    return lerp(und, -0.035, w)


def noise2(x, y, s=1.0):
    return (math.sin(x * 0.37 * s + 1.7) * math.cos(y * 0.41 * s + 0.3)
            + 0.6 * math.sin((x + y) * 0.71 * s + 4.0) + 0.4 * math.sin((x - y) * 1.3 * s)) / 2.0


def ground_col(x, y, h):
    v = 0.78 + 0.18 * noise2(x, y, 0.6) + 0.06 * noise2(x, y, 3.1)
    v = max(0.45, min(1.0, v))
    dry = 0.5 + 0.5 * noise2(x + 40, y - 11, 0.25)           # greener vs greyer patches
    return (v * (0.90 + 0.10 * (1 - dry)), v * (0.98 + 0.02 * dry), v * (0.90 + 0.06 * dry), 1.0)


def axis_lines(core_lo, core_hi, core_step, lo, hi, far_step):
    pts = []
    x = core_lo
    while x >= lo:
        pts.append(x)
        x -= far_step
    x = core_lo
    while x <= core_hi + 1e-6:
        pts.append(x)
        x += core_step
    x = core_hi + far_step
    while x <= hi + 1e-6:
        pts.append(x)
        x += far_step
    return sorted(set(round(p, 4) for p in pts))


def build_ground(root, mat):
    xs = axis_lines(-40, 40, 1.0, -110, 110, 6.0)
    ys = axis_lines(-45, 70, 1.0, -120, 120, 6.0)
    mb = MB()
    for y in ys:
        for x in xs:
            h = ground_h(x, y)
            mb.vert((x, y, h), ground_col(x, y, h))
    nx = len(xs)
    for j in range(len(ys) - 1):
        for i in range(nx - 1):
            a = j * nx + i
            mb.face(a, a + 1, a + nx + 1, a + nx)
    return to_object("Ground", mb, mat, root, smooth=True)


def hill_col(r, h):
    t = max(0.0, min(1.0, h / 0.8))
    v = 0.55 + 0.25 * (1 - t)
    return (v * 0.92, v * 0.98, v * 1.08, 1.0)   # darker, faintly cool toward the crest


def build_hills(root, mat):
    R0, R1, NR, NT = 15.0, 80.0, 34, 180
    mb = MB()
    rs = [R0 + (R1 - R0) * (k / NR) ** 1.6 for k in range(NR + 1)]
    for r in rs:
        for t in range(NT):
            th = 2 * math.pi * t / NT
            x, y = r * math.cos(th), r * math.sin(th)
            amp = 0.30 + 0.50 * (0.5 + 0.5 * math.sin(2 * th + 1.0) * math.cos(3 * th + 0.4)) \
                + 0.06 * math.sin(7 * th + 2.0)
            amp = max(0.3, min(0.8, amp))
            r0 = 22.0 + 2.5 * math.sin(3 * th + 0.8)
            ridge = amp * math.exp(-((r - r0) / 3.6) ** 2)
            ridge += 0.45 * amp * math.exp(-((r - (r0 + 16)) / 5.0) ** 2) * (0.6 + 0.4 * math.sin(5 * th))
            ridge += 0.03 * math.sin(th * 19 + r * 0.7) * ridge
            taper = smoothstep(R0, R0 + 3.0, r)
            h = ground_h(x, y) + 0.001 + ridge * taper
            mb.vert((x, y, h), hill_col(r, ridge))
    for k in range(NR):
        for t in range(NT):
            a = k * NT + t
            b = k * NT + (t + 1) % NT
            mb.face(a, b, b + NT, a + NT)
    ob = to_object("Hills", mb, mat, root, smooth=True)
    return ob


def build_lake(root, mat):
    NS = 72
    outline = []
    for k in range(NS):
        th = 2 * math.pi * k / NS
        # radial search for q == 1.0 along the ray (bisection on lake_q)
        lo, hi = 0.0, 3.0
        for _ in range(24):
            mid = (lo + hi) / 2
            x = LAKE_C[0] + math.cos(th) * LAKE_A * mid
            y = LAKE_C[1] + math.sin(th) * LAKE_B * mid
            if lake_q(x, y) < 1.0:
                lo = mid
            else:
                hi = mid
        outline.append((LAKE_C[0] + math.cos(th) * LAKE_A * lo, LAKE_C[1] + math.sin(th) * LAKE_B * lo))
    mb = MB()
    uvs = []
    rings = [0.0, 0.33, 0.66, 1.0]
    mb.vert((LAKE_C[0], LAKE_C[1], LAKE_TOP))
    uvs.append((0.5, 0.5))
    for s in rings[1:]:
        for (px, py) in outline:
            x = LAKE_C[0] + (px - LAKE_C[0]) * s
            y = LAKE_C[1] + (py - LAKE_C[1]) * s
            mb.vert((x, y, LAKE_TOP))
            uvs.append(((x - (LAKE_C[0] - LAKE_A * 1.3)) / (2.6 * LAKE_A),
                        (y - (LAKE_C[1] - LAKE_B * 1.3)) / (2.6 * LAKE_B)))
    for k in range(NS):
        mb.face(0, 1 + k, 1 + (k + 1) % NS)
    for r in range(len(rings) - 2):
        a0, a1 = 1 + r * NS, 1 + (r + 1) * NS
        for k in range(NS):
            j = (k + 1) % NS
            mb.face(a0 + k, a1 + k, a1 + j, a0 + j)
    return to_object("Lake", mb, mat, root, smooth=True, uvs=uvs)


# =========================================================================================
# people
# =========================================================================================
def build_person(name, root, mat, arms_up):
    """1.8 m (0.018) standing figure, feet at z=0, facing local +Y (toward the stage)."""
    mb = MB()
    s = 0.01  # 1 m
    # legs (slightly tapered), feet blocks
    for sx in (-1, 1):
        ocyl(mb, (sx * 0.10 * s, 0, 0.0), (sx * 0.11 * s, 0, 0.88 * s), 0.075 * s, 0.085 * s, 6)
        aabox(mb, (sx * 0.10 * s - 0.07 * s, -0.04 * s, 0), (sx * 0.10 * s + 0.07 * s, 0.22 * s, 0.06 * s))
    # pelvis + torso (tapered box, wider at the shoulders)
    aabox(mb, (-0.17 * s, -0.09 * s, 0.82 * s), (0.17 * s, 0.09 * s, 0.98 * s))
    b = len(mb.v)
    prof = [(-0.16, -0.085, 0.96), (0.16, -0.085, 0.96), (0.16, 0.085, 0.96), (-0.16, 0.085, 0.96),
            (-0.215, -0.10, 1.47), (0.215, -0.10, 1.47), (0.215, 0.10, 1.47), (-0.215, 0.10, 1.47)]
    for p in prof:
        mb.vert((p[0] * s, p[1] * s, p[2] * s))
    for q in ((0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)):
        mb.face(*[b + i for i in q])
    # neck + head
    ocyl(mb, (0, 0, 1.45 * s), (0, 0, 1.56 * s), 0.045 * s, 0.045 * s, 6)
    hc = Vector((0, 0.01 * s, 1.67 * s))
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=8, v_segments=6, radius=0.115 * s)
    b0 = len(mb.v)
    for vtx in bm.verts:
        mb.vert(hc + Vector((vtx.co.x, vtx.co.y * 1.05, vtx.co.z * 1.15)))
    for f in bm.faces:
        mb.face(*[b0 + vtx.index for vtx in f.verts])
    bm.free()
    # arms: shoulder -> hand
    for sx in (-1, 1):
        sh = Vector((sx * 0.25 * s, 0, 1.42 * s))
        if arms_up:
            ang = math.radians(28)
            hand = sh + Vector((sx * math.sin(ang) * 0.72 * s, 0.02 * s, math.cos(ang) * 0.72 * s))
        else:
            hand = sh + Vector((sx * 0.02 * s, 0.0, -0.66 * s))
        ocyl(mb, sh, hand, 0.055 * s, 0.045 * s, 6)
        # hand / fist
        h2 = hand + (hand - sh).normalized() * 0.09 * s
        ocyl(mb, hand, h2, 0.05 * s, 0.04 * s, 6)
    return to_object(name, mb, mat, root, closed=False, smooth=False)


# =========================================================================================
# stage
# =========================================================================================
def sail_surface(side, root, mat):
    """Tensile sail, side = -1 (browser -x / left) or +1. Bilinear patch with concave edges."""
    Yc = 0.060
    P00 = Vector((side * 0.150, Yc, 0.116))         # inner top (on the truss)
    P01 = Vector((side * 0.150, Yc, 0.056))         # inner bottom (on the side rigging truss)
    P10 = Vector((side * 0.330, 0.052, 0.080))      # outer top = pole top
    P11 = Vector((side * 0.300, 0.030, 0.012))      # outer bottom = ground anchor
    NU, NV = 28, 14
    mb = MB()
    for j in range(NV + 1):
        v = j / NV
        for i in range(NU + 1):
            u = i / NU
            p = (P00 * (1 - u) * (1 - v) + P10 * u * (1 - v) + P01 * (1 - u) * v + P11 * u * v)
            bulge = math.sin(math.pi * u)
            p.z += -0.016 * bulge * (1 - v) ** 2 + 0.020 * bulge * v ** 2     # concave top / bottom edges
            p.x += -side * 0.014 * bulge * (v * (1 - v)) * 4 * 0.5            # edges pull inward
            p.y += 0.016 * bulge * math.sin(math.pi * v) + 0.008 * u * (1 - v)  # slight billow
            mb.vert(p)
    nu = NU + 1
    for j in range(NV):
        for i in range(NU):
            a = j * nu + i
            mb.face(a, a + 1, a + nu + 1, a + nu)
    return to_object("Sail_L" if side < 0 else "Sail_R", mb, mat, root, smooth=True), (P10, P11)


# =========================================================================================
# v1 : detailed venue  (enabled with `-- --v1`; writes cloudscape-event-v1.glb / Cloudscape-Event-v1.blend)
# =========================================================================================
def C3(r, g, b, a=1.0):
    return (r, g, b, a)


def cbox(mb, c, size, col=None, axes=None):
    """Oriented box centred at c with size (sx, sy, sz); axes = three unit vectors (default world)."""
    ux, uy, uz = axes or (Vector((1, 0, 0)), Vector((0, 1, 0)), Vector((0, 0, 1)))
    c = Vector(c)
    hx, hy, hz = size[0] / 2, size[1] / 2, size[2] / 2
    b = len(mb.v)
    for sz in (-1, 1):
        for (sx, sy) in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            mb.vert(c + ux * (sx * hx) + uy * (sy * hy) + uz * (sz * hz), col)
    for q in ((0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)):
        mb.face(*[b + i for i in q])


def bar(mb, p0, p1, t, col=None):
    """Open square prism (4 sides, 8 tris) for braces / rails / wires."""
    p0, p1 = Vector(p0), Vector(p1)
    u, v = frame(p1 - p0)
    b = len(mb.v)
    for p in (p0, p1):
        for su, sv in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            mb.vert(p + u * (su * t / 2) + v * (sv * t / 2), col)
    for i in range(4):
        j = (i + 1) % 4
        mb.face(b + i, b + j, b + 4 + j, b + 4 + i)


def ring_frame(d, ref=(0, 1, 0)):
    d = Vector(d).normalized()
    r = Vector(ref)
    if abs(d.dot(r)) > 0.95:
        r = Vector((0, 0, 1)) if abs(d.z) < 0.95 else Vector((1, 0, 0))
    u = d.cross(r).normalized()
    v = u.cross(d).normalized()
    return u, v


def tube(mb, pts, rad, seg=8, col=None, caps=(True, True), ref=(0, 1, 0), fold=0.0, phase=0.0):
    """Elliptical tube through pts with per-point radii (r or (rx, ry)); rounded caps."""
    pts = [Vector(p) for p in pts]
    n = len(pts)
    rad = [r if isinstance(r, tuple) else (r, r) for r in rad]
    dirs = []
    for i in range(n):
        a = pts[max(i - 1, 0)]
        b = pts[min(i + 1, n - 1)]
        dirs.append((b - a).normalized())
    base = len(mb.v)
    frames = []
    for i in range(n):
        u, v = ring_frame(dirs[i], ref)
        frames.append((u, v))
        rx, ry = rad[i]
        for k in range(seg):
            a = 2 * math.pi * k / seg
            fk = 1.0 + fold * (0.6 * math.sin(2 * a + phase + i * 1.3) + 0.4 * math.sin(3 * a - phase + i * 2.1)) if fold else 1.0
            mb.vert(pts[i] + u * (math.cos(a) * rx * fk) + v * (math.sin(a) * ry * fk), col)
    for i in range(n - 1):
        for k in range(seg):
            j = (k + 1) % seg
            mb.face(base + i * seg + k, base + i * seg + j, base + (i + 1) * seg + j, base + (i + 1) * seg + k)
    for end, (i, sgn) in enumerate(((0, -1), (n - 1, 1))):
        if not caps[end]:
            continue
        rx, ry = rad[i]
        u, v = frames[i]
        d = dirs[i] * sgn
        rr = min(rx, ry)
        ring = len(mb.v)
        for k in range(seg):
            a = 2 * math.pi * k / seg
            mb.vert(pts[i] + d * (0.72 * rr) + u * (math.cos(a) * rx * 0.70) + v * (math.sin(a) * ry * 0.70), col)
        pole = mb.vert(pts[i] + d * rr, col)
        rb = base + i * seg
        for k in range(seg):
            j = (k + 1) % seg
            mb.face(rb + k, rb + j, ring + j, ring + k)
            mb.face(ring + k, ring + j, pole)


def ellipsoid(mb, c, radii, seg=10, rings=4, col=None, axis=(0, 0, 1), ref=(0, 1, 0)):
    """Ellipsoid: radii = (along u, along v, along axis). Pole-to-pole with `rings` latitude rings."""
    c = Vector(c)
    w = Vector(axis).normalized()
    u, v = ring_frame(w, ref)
    rx, ry, rz = radii
    base = len(mb.v)
    for j in range(rings):
        phi = -math.pi / 2 + math.pi * (j + 1) / (rings + 1)
        cz, sz = math.cos(phi), math.sin(phi)
        for k in range(seg):
            a = 2 * math.pi * k / seg
            mb.vert(c + u * (math.cos(a) * rx * cz) + v * (math.sin(a) * ry * cz) + w * (sz * rz), col)
    bot = mb.vert(c - w * rz, col)
    top = mb.vert(c + w * rz, col)
    for k in range(seg):
        j = (k + 1) % seg
        mb.face(bot, base + j, base + k)
        mb.face(base + (rings - 1) * seg + k, base + (rings - 1) * seg + j, top)
    for r in range(rings - 1):
        for k in range(seg):
            j = (k + 1) % seg
            mb.face(base + r * seg + k, base + r * seg + j, base + (r + 1) * seg + j, base + (r + 1) * seg + k)


def loft(mb, rings, seg=12, col=None, power=2.0, caps=(True, True), fold=0.0, phase=0.0):
    """rings = [(z, cy, rx, ry), ...] bottom to top; superellipse cross-sections (power>2 = boxier)."""
    base = len(mb.v)
    e = 2.0 / power
    for ri, (z, cy, rx, ry) in enumerate(rings):
        for k in range(seg):
            a = 2 * math.pi * k / seg
            ca, sa = math.cos(a), math.sin(a)
            fk = 1.0 + fold * (0.25 if ri < 2 else 1.0) * (0.6 * math.sin(2 * a + phase + ri * 0.9) + 0.4 * math.sin(3 * a - phase + ri * 1.7)) if fold else 1.0
            x = rx * fk * math.copysign(abs(ca) ** e, ca)
            y = ry * fk * math.copysign(abs(sa) ** e, sa)
            mb.vert((x, cy + y, z), col)
    n = len(rings)
    for i in range(n - 1):
        for k in range(seg):
            j = (k + 1) % seg
            mb.face(base + i * seg + k, base + i * seg + j, base + (i + 1) * seg + j, base + (i + 1) * seg + k)
    if caps[0]:
        c = mb.vert((0, rings[0][1], rings[0][0]), col)
        for k in range(seg):
            mb.face(c, base + (k + 1) % seg, base + k)
    if caps[1]:
        c = mb.vert((0, rings[-1][1], rings[-1][0]), col)
        for k in range(seg):
            mb.face(base + (n - 1) * seg + k, base + (n - 1) * seg + (k + 1) % seg, c)


def mb_transform(mb, fn, start=0):
    for i in range(start, len(mb.v)):
        mb.v[i] = tuple(fn(Vector(mb.v[i])))


# -----------------------------------------------------------------------------------------
# people v1
# -----------------------------------------------------------------------------------------
SKIN = {"light": C3(0.42, 0.24, 0.17), "tan": C3(0.30, 0.16, 0.10), "olive": C3(0.22, 0.12, 0.075),
        "deep": C3(0.085, 0.045, 0.032)}
HAIR = {"black": C3(0.010, 0.009, 0.009), "brown": C3(0.040, 0.022, 0.013), "blond": C3(0.20, 0.14, 0.06),
        "auburn": C3(0.09, 0.025, 0.012)}
CLOTH = {"charcoal": C3(0.016, 0.017, 0.021), "navy": C3(0.006, 0.011, 0.030), "olive": C3(0.020, 0.025, 0.011),
         "burgundy": C3(0.032, 0.007, 0.012), "grey": C3(0.075, 0.078, 0.088), "black": C3(0.005, 0.005, 0.006),
         "denim": C3(0.012, 0.022, 0.045), "sand": C3(0.060, 0.050, 0.035)}

# arm presets in the RIGHT-arm frame (x = outward). (upper_dir, fore_dir, open_hand)
ARM_DOWN = ((0.10, 0.0, -1.0), (-0.08, 0.50, -0.85), False)
ARM_POCKET = ((0.18, -0.10, -1.0), (-0.55, 0.35, -0.80), False)
ARM_SWAY_OUT = ((0.45, 0.05, -0.90), (0.35, 0.40, -0.85), False)
ARM_UP = ((0.55, 0.10, 0.85), (0.20, 0.10, 1.0), True)
ARM_UP_WIDE = ((0.90, 0.05, 0.45), (0.50, 0.05, 0.90), True)
ARM_UP_FWD = ((0.35, 0.60, 0.75), (0.10, 0.70, 0.75), True)
ARM_PHONE = ((0.30, 0.60, -0.30), (-0.45, 0.30, 0.85), "phone")
ARM_BENT = ((0.25, 0.10, -0.95), (-0.35, 0.80, -0.35), False)
ARM_DJ = ((0.20, 0.25, -0.95), (-0.12, 0.95, -0.28), False)

PEOPLE_SPECS = [
    # name,            h,    skin,    hair,    hairstyle, top,        topstyle, pants,     shoe,    arms(R,L)                 lean(x,y,twist), sw
    dict(step=(0.03, -0.02, 0.02), name="Person", h=0.985, skin="tan", hair="black", style="short", top="charcoal", ts="tee", pants="navy", shoe="black",
         R=ARM_DOWN, L=ARM_BENT, lean=(0.0, 0.0, 0.05), sw=1.0, bd=1.0, hw=1.0),
    dict(step=(0.0, 0.0, 0.03), name="PersonArmsUp", h=0.975, skin="light", hair="brown", style="short", top="charcoal", ts="tee", pants="denim", shoe="grey",
         R=ARM_UP, L=ARM_UP, lean=(0.0, 0.0, 0.0), sw=1.0, bd=1.0, hw=1.0),
    dict(step=(0.0, 0.0, 0.035), name="Person_01", h=1.012, skin="light", hair="brown", style="short", top="olive", ts="hoodie_down", pants="black", shoe="black",
         R=ARM_POCKET, L=ARM_POCKET, lean=(0.0, 0.02, 0.0), sw=1.06, bd=1.08, hw=1.0, bag="backpack"),
    dict(step=(0.10, -0.05, 0.0), name="Person_02", h=0.945, skin="olive", hair="black", style="bun", top="grey", ts="tee", pants="black", shoe="sand",
         R=ARM_UP_WIDE, L=ARM_UP, lean=(0.03, 0.0, -0.08), sw=0.90, bd=0.90, hw=1.05),
    dict(step=(0.06, -0.06, 0.0), name="Person_03", h=1.0, skin="deep", hair="black", style="cap", top="navy", ts="jacket", pants="charcoal", shoe="grey",
         R=ARM_UP, L=ARM_DOWN, lean=(-0.06, 0.0, 0.10), sw=1.04, bd=1.02, hw=1.0),
    dict(step=(-0.07, 0.10, 0.015), name="Person_04", h=0.955, skin="light", hair="auburn", style="long", top="burgundy", ts="jacket", pants="denim", shoe="black",
         R=ARM_SWAY_OUT, L=ARM_SWAY_OUT, lean=(0.07, 0.01, -0.12), sw=0.92, bd=0.92, hw=1.06, bag="cross"),
    dict(step=(0.0, 0.0, 0.05), name="Person_05", h=0.99, skin="tan", hair="brown", style="bucket", top="grey", ts="jacket", pants="charcoal", shoe="black",
         R=ARM_PHONE, L=ARM_DOWN, lean=(0.0, 0.03, 0.12), sw=1.0, bd=1.0, hw=1.0),
    dict(step=(0.09, -0.03, 0.0), name="Person_06", h=1.0, skin="olive", hair="blond", style="beanie", top="navy", ts="hoodie_up", pants="olive", shoe="grey",
         R=ARM_UP_FWD, L=ARM_UP_WIDE, lean=(-0.04, 0.0, -0.10), sw=1.08, bd=1.10, hw=0.98),
]


def build_person_v1(name, root, mat, sp, dj=False):
    """~1.8 m figure, feet at z=0, facing +Y. Built in metres, scaled by 0.01 at the end."""
    mb = MB()
    sk = SKIN[sp["skin"]]
    hr = HAIR[sp["hair"]]
    top = CLOTH[sp["top"]]
    pants = CLOTH[sp["pants"]]
    shoe = CLOTH[sp["shoe"]]
    sole = (0.16, 0.16, 0.17, 1.0)
    sw, bd, hw = sp["sw"], sp["bd"], sp["hw"]
    ts = sp["ts"]
    longsleeve = ts != "tee"
    sleeve_col = top
    ph = (sum(ord(c) for c in sp["name"]) % 17) * 0.7          # per-variant fold phase

    # --- legs (trousers + shoes): thigh -> knee -> calf bulge -> ankle
    stepR, stepL, spread = sp.get("step", (0.0, 0.0, 0.0))
    for sx in (-1, 1):
        st = stepR if sx > 0 else stepL
        hip = Vector((sx * 0.074 * hw, 0.0, 0.94))
        knee = Vector((sx * (0.100 * hw + spread * 0.5), 0.038 + 0.55 * st, 0.50 + (0.012 if st < -0.03 else 0.0)))
        calf = Vector((sx * (0.100 * hw + spread * 0.75), 0.000 + 0.80 * st, 0.30))
        ankle = Vector((sx * (0.104 * hw + spread), -0.012 + st, 0.090 + (0.045 if st < -0.03 else 0.0)))
        tube(mb, [hip, (hip + knee) / 2, knee], [(0.086 * bd, 0.088 * bd), (0.084 * bd, 0.084 * bd), (0.066, 0.066)], 8, pants,
             caps=(False, False), fold=0.05, phase=ph + sx)
        tube(mb, [knee, calf, ankle], [(0.066, 0.066), (0.068, 0.072), (0.050, 0.050)], 8, pants, caps=(False, True),
             fold=0.05, phase=ph + 2 + sx)
        ellipsoid(mb, knee, (0.070, 0.068, 0.070), 8, 2, pants)
        # shoe: upper + sole
        ellipsoid(mb, (ankle.x, 0.070 + st, ankle.z - 0.032), (0.054, 0.135, 0.050), 8, 3, shoe)
        ellipsoid(mb, (ankle.x, 0.074 + st, ankle.z - 0.074), (0.056, 0.142, 0.018), 8, 2, sole)
    # --- pelvis (trousers) and torso (top)
    loft(mb, [(0.80, 0.0, 0.138 * hw, 0.088), (0.92, 0.0, 0.156 * hw, 0.098), (1.02, 0.0, 0.142, 0.092)], 12, pants,
         caps=(True, False))
    jack = ts in ("jacket", "hoodie_down", "hoodie_up")
    hem = 0.80 if jack else 0.88
    ex = 0.012 if ts != "tee" else 0.007
    torso = [(hem - 0.03, 0.0, 0.152 * hw + ex, 0.102 + ex),
             (hem, 0.0, 0.158 * hw + ex, 0.104 + ex), (0.92, 0.0, 0.174 * hw + ex, 0.113 + ex),
             (1.05, 0.0, 0.156 * bd + ex, 0.104 * bd + ex), (1.18, 0.0, 0.172 * sw * bd, 0.108 * bd),
             (1.30, -0.002, 0.194 * sw, 0.108), (1.38, -0.006, 0.212 * sw, 0.098),
             (1.44, -0.010, 0.170 * sw, 0.082), (1.49, -0.010, 0.095, 0.070), (1.52, -0.008, 0.060, 0.058)]
    loft(mb, torso, 14, top, power=2.4, caps=(True, True), fold=0.04 if jack else 0.02, phase=ph)
    if ts in ("jacket", "hoodie_down", "hoodie_up"):                         # collar / neckline roll
        tube(mb, [(0, -0.012, 1.475), (0, -0.002, 1.54)], [(0.098 * sw, 0.086), (0.068, 0.066)], 10, top, caps=(False, False))
    # --- neck, head, face details, ears
    tube(mb, [(0, 0.000, 1.46), (0, 0.016, 1.60)], [0.058, 0.052], 8, sk, caps=(False, False))
    hc = Vector((0, 0.018, 1.685))
    ellipsoid(mb, hc, (0.082, 0.102, 0.120), 12, 6, sk)
    ellipsoid(mb, hc + Vector((0, 0.100, -0.020)), (0.012, 0.020, 0.024), 6, 2, sk)           # nose
    ellipsoid(mb, hc + Vector((0, 0.058, -0.080)), (0.042, 0.038, 0.032), 8, 2, sk)            # jaw / chin
    for sx in (-1, 1):
        ellipsoid(mb, hc + Vector((sx * 0.081, -0.005, -0.005)), (0.011, 0.019, 0.032), 6, 2, sk)
        ellipsoid(mb, hc + Vector((sx * 0.032, 0.090, 0.012)), (0.010, 0.006, 0.007), 6, 1, C3(0.012, 0.010, 0.010))   # eyes
        tube(mb, [hc + Vector((sx * 0.052, 0.087, 0.036)), hc + Vector((sx * 0.016, 0.097, 0.040))], [0.005, 0.005], 4, hr,
             caps=(False, False))                                                                                    # brows
    ellipsoid(mb, hc + Vector((0, 0.094, -0.048)), (0.020, 0.007, 0.006), 6, 1, tuple(c * 0.55 for c in sk[:3]) + (1.0,))  # mouth
    # --- hair / headwear
    style = sp["style"]
    if style != "none":
        ellipsoid(mb, hc + Vector((0, -0.034, 0.020)), (0.093, 0.110, 0.122), 12, 5, hr)
    if style == "bun":
        ellipsoid(mb, hc + Vector((0, -0.090, 0.108)), (0.048, 0.048, 0.046), 8, 3, hr)
    elif style == "long":
        tube(mb, [hc + Vector((0, -0.060, 0.02)), (0, -0.078, 1.50), (0, -0.080, 1.22)],
             [(0.095, 0.048), (0.098, 0.046), (0.074, 0.034)], 8, hr, caps=(False, True))
    elif style == "cap":
        capc = CLOTH["black"] if sp["top"] != "black" else CLOTH["charcoal"]
        ellipsoid(mb, hc + Vector((0, -0.005, 0.046)), (0.096, 0.114, 0.084), 12, 4, capc)
        ellipsoid(mb, hc + Vector((0, 0.118, 0.012)), (0.068, 0.084, 0.007), 8, 2, capc)
    elif style == "beanie":
        ellipsoid(mb, hc + Vector((0, -0.010, 0.052)), (0.098, 0.114, 0.098), 12, 4, CLOTH["grey"])
        tube(mb, [hc + Vector((0, 0, 0.012)), hc + Vector((0, 0, 0.026))], [(0.101, 0.118)] * 2, 12, CLOTH["charcoal"],
             caps=(False, False))
    elif style == "bucket":
        ellipsoid(mb, hc + Vector((0, 0.000, 0.062)), (0.090, 0.108, 0.078), 12, 4, CLOTH["sand"])
        ellipsoid(mb, hc + Vector((0, 0.005, 0.032)), (0.158, 0.162, 0.011), 12, 2, CLOTH["sand"])
    if ts == "hoodie_down":
        ellipsoid(mb, (0, -0.075, 1.495), (0.135, 0.092, 0.080), 10, 3, top)
    elif ts == "hoodie_up":
        ellipsoid(mb, hc + Vector((0, -0.030, 0.000)), (0.106, 0.126, 0.142), 12, 5, top)
    # --- bags (silhouette variety)
    bag = sp.get("bag")
    bagc = CLOTH["charcoal"] if sp["top"] != "charcoal" else CLOTH["sand"]
    if bag == "backpack":
        ellipsoid(mb, (0, -0.150, 1.150), (0.150, 0.085, 0.190), 10, 4, bagc)
        for sx in (-1, 1):
            tube(mb, [(sx * 0.115, 0.010, 1.40), (sx * 0.125, -0.050, 1.30), (sx * 0.110, -0.080, 1.10)], [0.020] * 3, 6, bagc,
                 caps=(False, False))
    elif bag == "cross":
        tube(mb, [(-0.19, 0.0, 1.36), (0.0, 0.128, 1.15), (0.17, 0.022, 0.90)], [(0.018, 0.012)] * 3, 6, bagc, caps=(False, False))
        ellipsoid(mb, (0.17, -0.02, 0.88), (0.075, 0.050, 0.090), 8, 3, bagc)
    # --- arms
    for sx in (-1, 1):
        ud, fd, hand = sp["R"] if sx > 0 else sp["L"]
        ud = Vector((sx * ud[0], ud[1], ud[2])).normalized()
        fd = Vector((sx * fd[0], fd[1], fd[2])).normalized()
        sh = Vector((sx * 0.205 * sw, -0.004, 1.395))
        elbow = sh + ud * 0.285
        wrist = elbow + fd * 0.255
        ellipsoid(mb, sh, (0.064, 0.062, 0.064), 8, 3, sleeve_col)
        tube(mb, [sh, (sh + elbow) / 2, elbow], [0.060, 0.056, 0.048], 8, sleeve_col, caps=(False, False), fold=0.05, phase=ph + sx)
        ellipsoid(mb, elbow, (0.050, 0.050, 0.050), 8, 2, sleeve_col)
        tube(mb, [elbow, (elbow + wrist) / 2, wrist], [0.047, 0.044, 0.034], 8, sleeve_col if longsleeve else sk,
             caps=(False, False), fold=0.04 if longsleeve else 0.0, phase=ph + 3 + sx)
        if longsleeve:
            tube(mb, [wrist - fd * 0.05, wrist + fd * 0.004], [0.040, 0.036], 8, sleeve_col, caps=(False, False))
        hu, hv = ring_frame(fd)
        palm = wrist + fd * 0.058
        if hand is True:
            ellipsoid(mb, palm, (0.043, 0.017, 0.060), 8, 2, sk, axis=fd)
            tip = wrist + fd * 0.105
            for (off, ln, sp_) in ((-0.026, 0.070, -0.10), (-0.009, 0.082, -0.03), (0.009, 0.078, 0.03), (0.026, 0.062, 0.10)):
                p0 = tip + hu * off
                tube(mb, [p0, p0 + (fd + hu * sp_).normalized() * ln], [0.0090, 0.0075], 5, sk, caps=(False, True))
            inw = Vector((-sx, 0, 0))
            inw = (inw - fd * inw.dot(fd)).normalized()
            th0 = wrist + fd * 0.045 + inw * 0.034
            tube(mb, [th0, th0 + (fd * 0.7 + inw * 0.7).normalized() * 0.062], [0.012, 0.009], 5, sk, caps=(False, True))
        else:
            ellipsoid(mb, palm, (0.043, 0.027, 0.062), 8, 3, sk, axis=fd)
            if hand == "phone":
                pc = wrist + fd * 0.115
                cbox(mb, pc, (0.036, 0.008, 0.075), C3(0.20, 0.26, 0.42), (hu, hv, fd))
    # --- pose: lean / sway / twist of the upper body about the feet
    lx, ly, tw = sp["lean"]
    if lx or ly or tw:
        def pose(p):
            t = max(0.0, p.z - 0.30) / 1.5
            t = t * t
            a = tw * smoothstep(0.7, 1.5, p.z)
            c, s = math.cos(a), math.sin(a)
            x, y = p.x * c - p.y * s, p.x * s + p.y * c
            return Vector((x + lx * t, y + ly * t, p.z))
        mb_transform(mb, pose)
    k = 0.01 * sp["h"]
    mb_transform(mb, lambda p: p * k)
    return to_object(name, mb, mat, root, closed=True, smooth=True)


def build_dj_v1(root, mat):
    sp = dict(name="DJ_Figure", h=1.0, skin="olive", hair="black", style="short", top="black", ts="tee", pants="black",
              shoe="black", R=ARM_DJ, L=ARM_DJ, lean=(0.0, 0.03, 0.0), sw=1.0, bd=1.0, hw=1.0)
    ob = build_person_v1("DJ_Figure", root, mat, sp)
    # headphones (cans) as extra geometry merged into the same mesh
    return ob


# -----------------------------------------------------------------------------------------
# terrain v1
# -----------------------------------------------------------------------------------------
def lerp3(a, b, t):
    return tuple(lerp(a[i], b[i], t) for i in range(len(a)))


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def dirt_amount(x, y):
    """Worn earth: the crowd field, the entry path, trodden spots around the props."""
    n = 0.5 + 0.5 * noise2(x * 40 + 3, y * 40 - 5, 1.0)
    ex = smoothstep(0.34, 0.25, abs(x) + 0.03 * noise2(x * 30, y * 30, 1.0))
    ey = smoothstep(-0.56, -0.46, y + 0.02 * noise2(x * 25, y * 25, 1.0)) * smoothstep(0.02, -0.02, y)
    d = ex * ey * (0.55 + 0.45 * n)
    # entry path (wavy), widening toward the crowd
    px = 0.020 * math.sin(y * 7.0 + 0.4)
    pw = 0.014 + 0.010 * smoothstep(-1.0, -0.5, y)
    if y < -0.40:
        d = max(d, smoothstep(pw, pw * 0.45, abs(x - px)) * (0.55 + 0.45 * n))
    # branch path toward the bar tent / toilets (left)
    sd = seg_dist(x, y, -0.06, -0.50, -0.42, -0.36)
    d = max(d, smoothstep(0.014, 0.006, sd) * 0.8 * (0.6 + 0.4 * n))
    sd = seg_dist(x, y, -0.06, -0.50, -0.80, -0.36)
    d = max(d, smoothstep(0.012, 0.005, sd) * 0.7 * (0.6 + 0.4 * n))
    # trodden patches around FOH, bar tent, light towers
    for (cx, cy, r) in ((-0.04, -0.28, 0.045), (-0.42, -0.30, 0.07), (0.20, -0.04, 0.020), (-0.20, -0.04, 0.020)):
        d = max(d, smoothstep(r, r * 0.4, math.hypot(x - cx, y - cy)) * 0.75)
    return max(0.0, min(1.0, d))


GRASS_BASE = (0.018, 0.036, 0.024)
DIRT_COL = (0.060, 0.046, 0.034)
MUD_COL = (0.030, 0.027, 0.024)
SAND_COL = (0.070, 0.062, 0.050)


def ground_rgba(x, y):
    v = 0.78 + 0.18 * noise2(x, y, 0.6) + 0.06 * noise2(x, y, 3.1) + 0.05 * noise2(x * 30, y * 30, 1.0)
    v = max(0.45, min(1.1, v))
    dry = 0.5 + 0.5 * noise2(x + 40, y - 11, 0.25)
    # patches of drier, yellower grass and lusher darker grass
    gcol = (GRASS_BASE[0] * v * (0.90 + 0.35 * dry), GRASS_BASE[1] * v * (0.98 + 0.10 * dry), GRASS_BASE[2] * v * (0.90 - 0.1 * dry))
    d = dirt_amount(x, y)
    dv = 0.75 + 0.5 * (0.5 + 0.5 * noise2(x * 60, y * 60, 1.0))
    col = lerp3(gcol, tuple(c * dv for c in DIRT_COL), d)
    q = lake_q(x, y)
    if q < 1.7:
        m = smoothstep(1.55, 1.05, q)
        col = lerp3(col, MUD_COL, m * 0.9)
        s = smoothstep(1.30, 1.12, q) * smoothstep(0.80, 1.00, q)
        col = lerp3(col, SAND_COL, s * 0.55)
        if q < 1.0:
            col = lerp3(col, MUD_COL, 0.8)
    return (col[0], col[1], col[2], 1.0)


def ground_h_v1(x, y):
    und = (0.014 * math.sin(x * 0.11 + 1.3) * math.cos(y * 0.09 + 0.4)
           + 0.009 * math.sin(x * 0.23 + y * 0.17 + 2.0)
           + 0.007 * math.sin(y * 0.31 - x * 0.13))
    und *= smoothstep(2.5, 14.0, math.hypot(x, y + 0.25))
    q = lake_q(x, y)
    if q < 1.0:
        return -0.035 * (1 - smoothstep(0.62, 1.0, q))
    return und * smoothstep(1.0, 1.7, q)


def coarse_interp(fn, x, y):
    x0, y0 = math.floor(x), math.floor(y)
    fx, fy = x - x0, y - y0
    a, b = fn(x0, y0), fn(x0 + 1, y0)
    c, d = fn(x0, y0 + 1), fn(x0 + 1, y0 + 1)
    if isinstance(a, tuple):
        return lerp3(lerp3(a, b, fx), lerp3(c, d, fx), fy)
    return lerp(lerp(a, b, fx), lerp(c, d, fx), fy)


def frange(a, b, step):
    n = int(round((b - a) / step))
    return [round(a + i * (b - a) / n, 5) for i in range(n + 1)]


def build_ground_v1(root, mat):
    xs = axis_lines(-40, 40, 1.0, -110, 110, 6.0)
    ys = axis_lines(-45, 70, 1.0, -120, 120, 6.0)
    # refined patches (rect on integer lattice lines): venue + lake
    venue_x = frange(-1, -0.4, 0.1)[:-1] + frange(-0.4, 0.4, 0.02)[:-1] + frange(0.4, 1.0, 0.1)
    venue_y = frange(-1, -0.5, 0.1)[:-1] + frange(-0.5, 0.2, 0.02)[:-1] + frange(0.2, 1.0, 0.1)
    patches = [((-1, 1, -1, 1), venue_x, venue_y),
               ((3, 16, -14, 12), frange(3, 16, 0.5), frange(-14, 12, 0.5))]
    mb = MB()
    nx = len(xs)

    def cell_in_patch(x0, x1, y0, y1):
        for (r, _, _) in patches:
            if x0 >= r[0] - 1e-6 and x1 <= r[1] + 1e-6 and y0 >= r[2] - 1e-6 and y1 <= r[3] + 1e-6:
                return True
        return False
    idx = {}
    for j, y in enumerate(ys):
        for i, x in enumerate(xs):
            h = ground_h_v1(x, y)
            idx[(i, j)] = mb.vert((x, y, h), ground_rgba(x, y))
    for j in range(len(ys) - 1):
        for i in range(nx - 1):
            if cell_in_patch(xs[i], xs[i + 1], ys[j], ys[j + 1]):
                continue
            mb.face(idx[(i, j)], idx[(i + 1, j)], idx[(i + 1, j + 1)], idx[(i, j + 1)])
    for (r, pxs, pys) in patches:
        pid = {}
        for j, y in enumerate(pys):
            for i, x in enumerate(pxs):
                edge = (i == 0 or j == 0 or i == len(pxs) - 1 or j == len(pys) - 1)
                if edge:
                    h = coarse_interp(ground_h_v1, x, y)
                    c = coarse_interp(ground_rgba, x, y)
                else:
                    h = ground_h_v1(x, y)
                    c = ground_rgba(x, y)
                pid[(i, j)] = mb.vert((x, y, h), c)
        for j in range(len(pys) - 1):
            for i in range(len(pxs) - 1):
                mb.face(pid[(i, j)], pid[(i + 1, j)], pid[(i + 1, j + 1)], pid[(i, j + 1)])
    return to_object("Ground", mb, mat, root, smooth=True)


def hills_amp_v1(th):
    amp = (0.28 + 0.46 * (0.5 + 0.5 * math.sin(2 * th + 1.0) * math.cos(3 * th + 0.4))
           + 0.07 * math.sin(7 * th + 2.0) + 0.07 * math.sin(13 * th + 0.5) + 0.05 * math.sin(23 * th + 1.7)
           + 0.03 * math.sin(41 * th + 0.2))
    return max(0.2, min(0.95, amp))


def build_hills_v1(root, mat):
    R0, R1, NR, NT = 15.0, 80.0, 34, 240
    mb = MB()
    rs = [R0 + (R1 - R0) * (k / NR) ** 1.6 for k in range(NR + 1)]
    for r in rs:
        for t in range(NT):
            th = 2 * math.pi * t / NT
            x, y = r * math.cos(th), r * math.sin(th)
            amp = hills_amp_v1(th)
            r0 = 22.0 + 2.5 * math.sin(3 * th + 0.8) + 1.5 * math.sin(9 * th + 1.1)
            ridge = amp * math.exp(-((r - r0) / 3.6) ** 2)
            ridge += 0.45 * amp * math.exp(-((r - (r0 + 16)) / 5.0) ** 2) * (0.6 + 0.4 * math.sin(5 * th))
            ridge += 0.07 * math.sin(th * 37 + r * 1.3) * ridge + 0.04 * math.sin(th * 19 + r * 0.7) * ridge
            taper = smoothstep(R0, R0 + 3.0, r)
            h = ground_h_v1(x, y) + 0.001 + ridge * taper
            mb.vert((x, y, h), hill_col(r, ridge))
    for k in range(NR):
        for t in range(NT):
            a = k * NT + t
            b = k * NT + (t + 1) % NT
            mb.face(a, b, b + NT, a + NT)
    return to_object("Hills", mb, mat, root, smooth=True)


def build_hills_far(root, mat):
    """A second, taller, hazier mountain layer 6-11 km out: breaks the horizon into depth planes."""
    R0, R1, NR, NT = 45.0, 120.0, 10, 360
    mb = MB()
    rs = [R0 + (R1 - R0) * (k / NR) ** 1.4 for k in range(NR + 1)]
    for r in rs:
        for t in range(NT):
            th = 2 * math.pi * t / NT
            x, y = r * math.cos(th), r * math.sin(th)
            f = (math.sin(3 * th + 0.5) * 0.5 + math.sin(5 * th + 2.0) * 0.35 + math.sin(11 * th + 0.8) * 0.25
                 + math.sin(23 * th + 1.9) * 0.15 + math.sin(47 * th + 0.3) * 0.08 + math.sin(97 * th + 1.3) * 0.04)
            amp = 2.0 + 1.5 * f
            r0 = 78.0 + 6.0 * math.sin(4 * th + 1.0)
            ridge = amp * math.exp(-((r - r0) / 10.0) ** 2)
            taper = smoothstep(R0, R0 + 8.0, r)
            h = 0.012 + ridge * taper
            t_ = max(0.0, min(1.0, h / 3.5))
            v = 0.9 + 0.6 * (1 - t_)
            mb.vert((x, y, h), (v * 0.95, v * 1.02, v * 1.15, 1.0))
    for k in range(NR):
        for t in range(NT):
            a = k * NT + t
            b = k * NT + (t + 1) % NT
            mb.face(a, b, b + NT, a + NT)
    return to_object("Hills_Far", mb, mat, root, smooth=True)


def build_trees(root, mat):
    rnd = random.Random(77)
    mb = MB()
    n = 0
    tries = 0
    while n < 760 and tries < 30000:
        tries += 1
        r = rnd.uniform(3.4, 12.0)
        th = rnd.uniform(0, 2 * math.pi)
        x, y = r * math.cos(th), r * math.sin(th)
        if y < -2.0 and rnd.random() < 0.8:
            continue
        if lake_q(x, y) < 1.9:
            continue
        cl = 0.5 + 0.5 * noise2(x * 0.9, y * 0.9, 1.0)
        if cl < 0.52 and rnd.random() > 0.10:
            continue
        H = rnd.uniform(0.10, 0.22) * (0.7 + 0.6 * cl)
        w = H * rnd.uniform(0.20, 0.30)
        z0 = ground_h_v1(x, y)
        tint = rnd.uniform(0.7, 1.15)
        col = (0.012 * tint, 0.022 * tint, 0.018 * tint, 1.0)
        for (zb, zt, rr) in ((0.10, 0.62, 1.0), (0.38, 1.0, 0.66)):
            b = len(mb.v)
            for k in range(6):
                a = 2 * math.pi * k / 6 + rnd.uniform(-0.1, 0.1)
                mb.vert((x + math.cos(a) * w * rr, y + math.sin(a) * w * rr, z0 + H * zb), col)
            apex = mb.vert((x, y, z0 + H * zt + (0.12 * H if zt == 1.0 else 0.0)), col)
            for k in range(6):
                mb.face(b + k, b + (k + 1) % 6, apex)
        n += 1
    return to_object("Trees", mb, mat, root, smooth=False)


def build_lake_v1(root, mat):
    ob = build_lake(root, mat)
    return ob


def shore_point(th):
    lo, hi = 0.0, 3.0
    for _ in range(30):
        mid = (lo + hi) / 2
        x = LAKE_C[0] + math.cos(th) * LAKE_A * mid
        y = LAKE_C[1] + math.sin(th) * LAKE_B * mid
        if lake_q(x, y) < 1.0:
            lo = mid
        else:
            hi = mid
    return (LAKE_C[0] + math.cos(th) * LAKE_A * lo, LAKE_C[1] + math.sin(th) * LAKE_B * lo)


def build_jetty(root, mat_prop, warm_mb):
    """Small timber jetty reaching into the lake from its western shore (the shore nearest the venue)."""
    th = 3.4 + 0.10
    sx_, sy_ = shore_point(th)
    d = Vector((LAKE_C[0] - sx_, LAKE_C[1] - sy_, 0)).normalized()
    side = Vector((-d.y, d.x, 0))
    ax = (side, d, Vector((0, 0, 1)))
    mb = MB()
    L, Wd = 0.30, 0.0052
    top = LAKE_TOP + 0.0042
    n = 40
    rnd = random.Random(5)
    start = Vector((sx_, sy_, 0)) - d * 0.03
    for i in range(n):
        c = start + d * (L * (i + 0.5) / n)
        v = rnd.uniform(0.7, 1.0)
        cbox(mb, (c.x, c.y, top - 0.0003), (Wd, L / n * 0.86, 0.0006), (0.09 * v, 0.055 * v, 0.032 * v, 1), ax)
    for sgn in (-1, 1):                       # stringers
        p0 = start + side * (sgn * Wd * 0.38)
        p1 = start + d * L + side * (sgn * Wd * 0.38)
        bar(mb, (p0.x, p0.y, top - 0.0016), (p1.x, p1.y, top - 0.0016), 0.0008, (0.06, 0.04, 0.025, 1))
    for i in range(0, 9):                     # piles
        for sgn in (-1, 1):
            c = start + d * (L * i / 8) + side * (sgn * Wd * 0.5)
            ocyl_c(mb, (c.x, c.y, top - 0.0004), (c.x, c.y, -0.03), 0.00045, 5, (0.045, 0.032, 0.022, 1))
    # lamp posts with warm bulbs
    for i in (2, 5, 8):
        for sgn in (-1, 1):
            c = start + d * (L * i / 8) + side * (sgn * Wd * 0.5)
            ocyl_c(mb, (c.x, c.y, top), (c.x, c.y, top + 0.0042), 0.00032, 5, (0.04, 0.04, 0.045, 1))
            cbox(warm_mb, (c.x, c.y, top + 0.0046), (0.0007, 0.0007, 0.0009))
    return to_object("Jetty", mb, mat_prop, root, closed=True)


def ocyl_c(mb, p0, p1, r, seg, col):
    p0, p1 = Vector(p0), Vector(p1)
    u, v = frame(p1 - p0)
    base = len(mb.v)
    for p in (p0, p1):
        for k in range(seg):
            a = 2 * math.pi * k / seg
            mb.vert(p + (u * math.cos(a) + v * math.sin(a)) * r, col)
    for k in range(seg):
        j = (k + 1) % seg
        mb.face(base + k, base + j, base + seg + j, base + seg + k)
    mb.face(*[base + seg + k for k in range(seg)])


# -----------------------------------------------------------------------------------------
# stage dressing v1
# -----------------------------------------------------------------------------------------
def truss_v1(mb, p0, p1, half=0.004, chord=0.0010, diag=0.0006, step=0.0085, faces=(0, 1, 2, 3)):
    p0, p1 = Vector(p0), Vector(p1)
    d = p1 - p0
    L = d.length
    d.normalize()
    u, v = frame(d)
    corners = [u * half + v * half, -u * half + v * half, -u * half - v * half, u * half - v * half]
    for c in corners:
        obox(mb, p0 + c, p1 + c, chord)
    n = max(1, round(L / step))
    for k in faces:
        ca, cb = corners[k], corners[(k + 1) % 4]
        for i in range(n):
            a = p0 + d * (L * i / n) + (ca if i % 2 == 0 else cb)
            b = p0 + d * (L * (i + 1) / n) + (cb if i % 2 == 0 else ca)
            bar(mb, a, b, diag)
    # lacing rings every few bays (square frames) for the visible cross-bracing
    for i in range(0, n + 1, 4):
        q = [p0 + d * (L * i / n) + c for c in corners]
        for a in range(4):
            bar(mb, q[a], q[(a + 1) % 4], diag * 0.8)


def line_array(mb, x, y, ztop, n=14, W=0.0050, H=0.0030, D=0.0046, splay=1.5):
    hinge = Vector((x, y, ztop))
    for i in range(n):
        R = Matrix.Rotation(math.radians(splay * i * 0.9), 3, 'X')
        c = hinge + R @ Vector((0, 0, -H / 2))
        prof = [(-D / 2, H / 2), (-D / 2, -H / 2), (D / 2, -0.40 * H), (D / 2, 0.40 * H)]
        b = len(mb.v)
        for sx in (-W / 2, W / 2):
            for (ly, lz) in prof:
                mb.vert(c + R @ Vector((sx, ly, lz)))
        mb.face(b, b + 1, b + 2, b + 3)
        mb.face(b + 7, b + 6, b + 5, b + 4)
        for k in range(4):
            j = (k + 1) % 4
            mb.face(b + k, b + 4 + k, b + 4 + j, b + j)
        hinge = hinge + R @ Vector((0, 0, -H * 0.985))


def stairs(mb, side, y0, width=0.011, n=8, rise=0.001875, run=0.0030, x_edge=0.150):
    for k in range(n):
        xa = x_edge + (n - 1 - k) * run
        xb = x_edge + (n - k) * run
        lo = sorted((side * xa, side * xb))
        aabox(mb, (lo[0], y0, 0.0), (lo[1], y0 + width, (k + 1) * rise))
    # rails
    for yy in (y0 + 0.0004, y0 + width - 0.0004):
        p0 = (side * (x_edge + n * run), yy, 0.0030)
        p1 = (side * x_edge, yy, 0.0030 + n * rise)
        bar(mb, p0, p1, 0.0006)
        for kk in (0, 4, 7):
            xx = x_edge + (n - 0.5 - kk) * run
            zz = 0.0030 + (kk + 0.5) * rise
            bar(mb, (side * xx, yy, (kk + 1) * rise), (side * xx, yy, zz), 0.0005)


def make_led_material():
    import numpy as np
    W, H = 512, 192
    xs = np.linspace(0, 1, W)[None, :]
    ys = np.linspace(0, 1, H)[:, None]
    lav = np.array([0.72, 0.64, 0.94])
    ice = np.array([0.66, 0.85, 0.91])
    t = np.clip(ys * 0.8 + 0.12 * np.sin(xs * 6.0 + 1.0), 0, 1)               # bottom lavender -> top ice
    base = lav[None, None, :] * (1 - t[..., None]) + ice[None, None, :] * t[..., None]
    # soft luminous shapes: a large halo behind the DJ and two diagonal light bands
    halo = np.exp(-(((xs - 0.5) / 0.22) ** 2 + ((ys - 0.35) / 0.35) ** 2))
    band = 0.5 + 0.5 * np.sin((xs * 5.0 - ys * 3.0) * 3.14159)
    lum = 0.22 + 0.38 * halo + 0.16 * band * (0.4 + 0.6 * ys)
    img_px = base * lum[..., None]
    # LED module grid (subtle): dark lines every 1/18 of the width, 1/6 of the height
    gx = (np.abs(((xs * 18) % 1.0) - 0.5) > 0.47).astype(float)
    gy = (np.abs(((ys * 6) % 1.0) - 0.5) > 0.485).astype(float)
    img_px = img_px * (1 - 0.35 * np.clip(gx + gy, 0, 1))[..., None]
    rgba = np.concatenate([np.clip(img_px, 0, 1), np.ones((H, W, 1))], axis=2)
    img = bpy.data.images.new("LED_Gradient", W, H)
    img.pixels = rgba[::-1].flatten().tolist() if False else rgba.flatten().tolist()
    img.colorspace_settings.name = 'sRGB'
    img.pack()
    m = bpy.data.materials.new("M_LED")
    try:
        m.use_nodes = True
    except Exception:
        pass
    nt = m.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (0.01, 0.01, 0.01, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.3
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = img
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Emission Color"])
    bsdf.inputs["Emission Strength"].default_value = 3.0
    m.use_backface_culling = False
    return m


def rim_ring_pts(cx, cy, r, n):
    return [(cx + r * math.cos(2 * math.pi * k / n), cy + r * math.sin(2 * math.pi * k / n)) for k in range(n)]


def build_foh(root, m_prop, m_tent):
    """Front-of-house tent + mixing desk about 28 m behind the stage edge, offset left of the aisle."""
    cx, cy = -0.040, -0.280
    mb = MB()
    dark = (0.012, 0.012, 0.015, 1)
    steel = (0.05, 0.052, 0.06, 1)
    for sx in (-1, 1):
        for sy in (-1, 1):
            bar(mb, (cx + sx * 0.0195, cy + sy * 0.0195, 0.0), (cx + sx * 0.0195, cy + sy * 0.0195, 0.0032), 0.0008, steel)
    # desk + console + screens + flight cases
    cbox(mb, (cx, cy + 0.003, 0.0010), (0.0300, 0.0100, 0.0020), dark)
    cbox(mb, (cx, cy + 0.0035, 0.0023), (0.0160, 0.0050, 0.0007), (0.03, 0.03, 0.035, 1))
    for sx in (-1, 0, 1):
        cbox(mb, (cx + sx * 0.0055, cy + 0.0052, 0.0034), (0.0042, 0.0004, 0.0028), (0.20, 0.32, 0.46, 1))
    for sx in (-1, 1):
        cbox(mb, (cx + sx * 0.0145, cy + 0.003, 0.0035), (0.0040, 0.0050, 0.0070), dark)   # speaker
        cbox(mb, (cx + sx * 0.0175, cy - 0.0105, 0.0012), (0.0060, 0.0060, 0.0024), (0.025, 0.025, 0.03, 1))
    cbox(mb, (cx, cy - 0.011, 0.0007), (0.0120, 0.0040, 0.0014), (0.03, 0.028, 0.026, 1))
    foh = to_object("FOH", mb, m_prop, root, closed=True)
    mt = MB()
    eave, peak = 0.0030, 0.0043
    h = 0.0215
    c = [(cx - h, cy - h, eave), (cx + h, cy - h, eave), (cx + h, cy + h, eave), (cx - h, cy + h, eave)]
    pk = (cx, cy, peak)
    b = len(mt.v)
    for p in c:
        mt.vert(p)
    ap = mt.vert(pk)
    for k in range(4):
        mt.face(b + k, b + (k + 1) % 4, ap)
    # skirt
    b2 = len(mt.v)
    for p in c:
        mt.vert((p[0], p[1], eave - 0.0006))
    for k in range(4):
        mt.face(b + k, b2 + k, b2 + (k + 1) % 4, b + (k + 1) % 4)
    tent = to_object("FOH_Tent", mt, m_tent, root, smooth=False)
    return foh, tent


def build_tower(root, name, x, y, mat_steel, mb_house, mb_lav, mb_ice, sgn):
    mb = MB()
    H = 0.085
    half = 0.0030
    for sx in (-1, 1):
        for sy in (-1, 1):
            pass
    cols = [(half, half), (-half, half), (-half, -half), (half, -half)]
    truss_v1(mb, (x, y, 0.0006), (x, y, H), half=half, chord=0.00075, diag=0.00042, step=0.0060, faces=(0, 1, 2, 3))
    cbox(mb, (x, y, 0.0004), (0.0140, 0.0140, 0.0008))                      # base plate
    for sx in (-1, 1):
        for sy in (-1, 1):                                                # ballast legs
            bar(mb, (x + sx * 0.0035, y + sy * 0.0035, 0.0008), (x + sx * 0.0090, y + sy * 0.0090, 0.0008), 0.0007)
    # head truss with fixtures
    truss_v1(mb, (x - 0.0090, y, H + 0.0035), (x + 0.0090, y, H + 0.0035), half=0.0024, chord=0.0006, diag=0.0004,
             step=0.0050, faces=(0, 2))
    bar(mb, (x, y, H), (x, y, H + 0.0035), 0.0010)
    for i, fx in enumerate((-0.0075, -0.0045, -0.0015, 0.0015, 0.0045, 0.0075)):
        tgt = Vector((-sgn * 0.0, -0.0, 0.0))
        d = Vector((-sgn * 0.35, 0.55, -0.30)).normalized()     # aimed toward the stage / centre
        base = Vector((x + fx, y, H + 0.0035 + 0.0030))
        obox(mb_house, base - Vector((0, 0, 0.0008)), base + d * 0.0014, 0.0030)
        l0 = base + d * 0.0014
        obox(mb_lav if i % 2 == 0 else mb_ice, l0, l0 + d * 0.0010, 0.0024)
    return to_object(name, mb, mat_steel, root, closed=True)


def build_bartent(root, m_prop, m_tent, warm_mb):
    cx, cy = -0.420, -0.300
    mb = MB()
    steel = (0.05, 0.052, 0.06, 1)
    for sx in (-1, 1):
        for sy in (-1, 1):
            bar(mb, (cx + sx * 0.0300, cy + sy * 0.0500, 0.0), (cx + sx * 0.0300, cy + sy * 0.0500, 0.0030), 0.0009, steel)
    cbox(mb, (cx, cy - 0.0420, 0.0006), (0.0580, 0.0070, 0.0012), (0.07, 0.045, 0.030, 1))      # counter
    cbox(mb, (cx, cy - 0.0420, 0.0013), (0.0600, 0.0090, 0.0003), (0.10, 0.07, 0.05, 1))
    for k in range(5):
        cbox(mb, (cx - 0.020 + 0.010 * k, cy - 0.050, 0.0022), (0.0030, 0.0014, 0.0017), (0.2, 0.1, 0.04, 1))   # crates
    for sx in (-1, 1):                                                                   # tables
        cbox(mb, (cx + sx * 0.012, cy + 0.015, 0.0009), (0.010, 0.010, 0.0004), (0.06, 0.04, 0.03, 1))
        bar(mb, (cx + sx * 0.012, cy + 0.015, 0.0), (cx + sx * 0.012, cy + 0.015, 0.0009), 0.0007, steel)
    to_object("BarTent_Props", mb, m_prop, root, closed=True)
    mt = MB()
    e, pk = 0.0030, 0.0046
    corners = [(cx - 0.0340, cy - 0.0540, e), (cx + 0.0340, cy - 0.0540, e), (cx + 0.0340, cy + 0.0540, e), (cx - 0.0340, cy + 0.0540, e)]
    b = len(mt.v)
    for p in corners:
        mt.vert(p)
    r0 = mt.vert((cx, cy - 0.0200, pk))
    r1 = mt.vert((cx, cy + 0.0200, pk))
    mt.face(b, b + 1, r0)
    mt.face(b + 1, b + 2, r1, r0)
    mt.face(b + 2, b + 3, r1)
    mt.face(b + 3, b, r0, r1)
    bt = to_object("BarTent", mt, m_tent, root, smooth=False)
    # warm string lights along the eaves
    for (p0, p1) in ((corners[0], corners[1]), (corners[1], corners[2]), (corners[2], corners[3]), (corners[3], corners[0])):
        for k in range(1, 9):
            t = k / 9
            x = lerp(p0[0], p1[0], t)
            y = lerp(p0[1], p1[1], t)
            z = e - 0.0003 - 0.0003 * math.sin(math.pi * t)
            cbox(warm_mb, (x, y, z), (0.0008, 0.0008, 0.0010))
    return bt


def build_festoons(root, m_steel, warm_mb):
    mb = MB()
    ys = (-0.060, -0.175, -0.290, -0.405)
    for sx in (-1, 1):
        px = sx * 0.300
        for y in ys:
            ocyl(mb, (px, y, 0.0), (px, y, 0.0060), 0.00055, 0.00040, 6)
        for a, bY in zip(ys[:-1], ys[1:]):
            n = 9
            for k in range(n + 1):
                t = k / n
                y = lerp(a, bY, t)
                z = 0.0058 - 0.0016 * math.sin(math.pi * t)
                if 0 < k < n:
                    cbox(warm_mb, (px, y, z - 0.0004), (0.0007, 0.0007, 0.0010))
    return to_object("Festoon_Poles", mb, m_steel, root, closed=True)


def build_toilets_fences(root, m_prop):
    mb = MB()
    rnd = random.Random(9)
    for i in range(8):
        x = -0.90 + i * 0.0125
        cbox(mb, (x, -0.340, 0.0115), (0.0120, 0.0120, 0.0230), (0.10 + 0.01 * rnd.random(), 0.17, 0.22, 1))
        cbox(mb, (x, -0.340 + 0.0061, 0.0105), (0.0080, 0.0003, 0.0185), (0.05, 0.07, 0.09, 1))
        cbox(mb, (x, -0.340, 0.0233), (0.0124, 0.0124, 0.0006), (0.30, 0.30, 0.32, 1))
    for i in range(3):
        cbox(mb, (-0.90 + (i + 9) * 0.0125, -0.340, 0.0100), (0.0120, 0.0120, 0.0200), (0.09, 0.09, 0.10, 1))   # utility trailers
    to_object("Toilets", mb, m_prop, root, closed=True)
    mf = MB()
    steel = (0.06, 0.062, 0.07, 1)

    def run(p0, p1, step=0.012):
        p0, p1 = Vector(p0), Vector(p1)
        n = max(1, round((p1 - p0).length / step))
        for i in range(n + 1):
            p = p0 + (p1 - p0) * (i / n)
            bar(mf, (p.x, p.y, 0.0), (p.x, p.y, 0.0020), 0.0004, steel)
        bar(mf, (p0.x, p0.y, 0.0019), (p1.x, p1.y, 0.0019), 0.0003, steel)
        bar(mf, (p0.x, p0.y, 0.0008), (p1.x, p1.y, 0.0008), 0.0003, steel)
    run((-0.34, -0.03, 0), (-0.34, -0.48, 0))
    run((0.34, -0.03, 0), (0.34, -0.48, 0))
    run((-0.34, -0.48, 0), (-0.045, -0.48, 0))
    run((0.045, -0.48, 0), (0.34, -0.48, 0))
    to_object("Fences", mf, m_prop, root, closed=True)


def build_barrier(root, m_bar):
    mb = MB()
    y = -0.027
    xl, xr = -0.17, 0.17
    pw = 0.0230
    n = int(round((xr - xl) / pw))
    for i in range(n):
        a = xl + i * pw
        b = a + pw * 0.985
        bar(mb, (a, y, 0.0105), (b, y, 0.0105), 0.0008)
        bar(mb, (a, y, 0.0100), (b, y, 0.0100), 0.0008)
        bar(mb, (a, y, 0.0020), (b, y, 0.0020), 0.0008)
        for k in range(0, 12):
            xx = a + (b - a) * k / 11
            bar(mb, (xx, y, 0.0020), (xx, y, 0.0105), 0.00030)
        for xx in (a + 0.0010, b - 0.0010):
            bar(mb, (xx, y - 0.0016, 0.0), (xx, y + 0.0008, 0.0020), 0.0007)
            bar(mb, (xx, y - 0.0016, 0.0), (xx, y + 0.0016, 0.0), 0.0007)
    return to_object("Barrier", mb, m_bar, root, closed=True)


def build_cable_runs(root, m_prop):
    mb = MB()
    x = -0.090
    y0, y1 = -0.2680, -0.0090
    n = 40
    for i in range(n):
        a = y0 + (y1 - y0) * i / n
        b = y0 + (y1 - y0) * (i + 1) / n - 0.0004
        col = (0.020, 0.020, 0.022, 1) if i % 2 == 0 else (0.060, 0.048, 0.008, 1)
        base = len(mb.v)
        for (xx, zz) in ((-0.0024, 0.0), (0.0024, 0.0), (0.0013, 0.0005), (-0.0013, 0.0005)):
            mb.vert((x + xx, a, zz), col)
            mb.vert((x + xx, b, zz), col)
        for (p, q) in ((0, 1), (1, 2), (2, 3), (3, 0)):
            mb.face(base + 2 * p, base + 2 * p + 1, base + 2 * q + 1, base + 2 * q)
        mb.face(base + 6, base + 4, base + 2, base + 0)
        mb.face(base + 1, base + 3, base + 5, base + 7)
    return to_object("CableRuns", mb, m_prop, root, closed=False, smooth=False)


def build_v1():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.name = "CloudscapeEvent"
    prev = bpy.data.collections.new("Preview")
    scene.collection.children.link(prev)

    m_ground = make_mat("M_Ground", (1.0, 1.0, 1.0), 0.0, 0.95, vcol=True)
    m_hills = make_mat("M_Hills", (0.011, 0.016, 0.021), 0.0, 0.95, vcol=True)
    m_hfar = make_mat("M_HillsFar", (0.016, 0.020, 0.036), 0.0, 1.0, vcol=True)
    m_trees = make_mat("M_Trees", (1.0, 1.0, 1.0), 0.0, 0.95, vcol=True)
    m_lake = make_mat("M_Lake", (0.004, 0.010, 0.018), 0.0, 0.04)
    m_steel = make_mat("M_TrussSteel", (0.030, 0.034, 0.042), 0.8, 0.4)
    m_sail = make_mat("M_Sail", (0.80, 0.82, 0.86), 0.0, 0.6)
    m_deck = make_mat("M_StageDeck", (0.006, 0.006, 0.008), 0.1, 0.35)
    m_back = make_mat("M_Backdrop", (0.003, 0.003, 0.005), 0.0, 0.9)
    m_lav = make_mat("M_FixtureLavender", (0.01, 0.01, 0.01), 0.0, 0.3, emit=hexrgb("#B8A4F0"), strength=14)
    m_ice = make_mat("M_FixtureIce", (0.01, 0.01, 0.01), 0.0, 0.3, emit=hexrgb("#A9D8E8"), strength=14)
    m_ledpod = make_mat("M_LED", (0.01, 0.01, 0.01), 0.0, 0.3, emit=hexrgb("#A9D8E8"), strength=6)
    m_ledwall = make_led_material()
    m_ledwall.name = "M_LEDWall"
    m_spk = make_mat("M_Speaker", (0.014, 0.014, 0.017), 0.3, 0.55)
    m_prop = make_mat("M_Props", (1.0, 1.0, 1.0), 0.0, 0.8, vcol=True)
    m_warm = make_mat("M_Warm", (0.01, 0.01, 0.01), 0.0, 0.4, emit=hexrgb("#FFB866"), strength=7)
    m_bar = make_mat("M_Barrier", (0.14, 0.145, 0.16), 0.9, 0.35)
    m_tent = make_mat("M_Tent", (0.62, 0.64, 0.68), 0.0, 0.7)
    m_person = make_mat("M_Person", (1.0, 1.0, 1.0), 0.0, 0.82, vcol=True)

    root = empty("CloudscapeEvent", None, browser_to_blender(*STAGE_BROWSER), 'PLAIN_AXES', 0.2)

    build_ground_v1(root, m_ground)
    build_hills_v1(root, m_hills)
    build_hills_far(root, m_hfar)
    build_trees(root, m_trees)
    build_lake(root, m_lake)
    mb_warm = MB()
    build_jetty(root, m_prop, mb_warm)

    # ---- deck, riser, backdrop, fascia
    W2, D, DECK, TOP = 0.150, 0.120, 0.015, 0.120
    mb = MB()
    aabox(mb, (-W2, 0.0, 0.0), (W2, D, DECK))
    aabox(mb, (-0.034, 0.036, DECK), (0.034, 0.078, DECK + 0.0065))                 # DJ riser
    to_object("Stage_Deck", mb, m_deck, root, closed=True)
    mb = MB()
    aabox(mb, (-0.146, 0.113, DECK), (0.146, 0.1138, TOP - 0.006))
    to_object("Stage_Backdrop", mb, m_back, root, closed=True)
    # side-fill monitors at the deck edge (v0 name kept)
    mb = MB()
    for sx in (-1, 1):
        cbox(mb, (sx * 0.1100, 0.014, DECK + 0.0020), (0.0140, 0.0070, 0.0040), None)
        cbox(mb, (sx * 0.0680, 0.012, DECK + 0.0010), (0.0050, 0.0040, 0.0020), None)
    to_object("Stage_Speakers", mb, m_spk, root, closed=True)

    # ---- LED wall (emissive, textured) + frame
    ly = 0.1088
    lx0, lx1, lz0, lz1 = -0.086, 0.086, 0.030, 0.090
    mb = MB()
    uvs = []
    nu, nv = 18, 6
    for j in range(nv + 1):
        for i in range(nu + 1):
            u, v = i / nu, j / nv
            mb.vert((lerp(lx0, lx1, u), ly, lerp(lz0, lz1, v)))
            uvs.append((u, v))
    for j in range(nv):
        for i in range(nu):
            a = j * (nu + 1) + i
            mb.face(a, a + nu + 1, a + nu + 2, a + 1)            # normal toward -Y (the crowd)
    to_object("Stage_LED", mb, m_ledwall, root, uvs=uvs)
    mb = MB()
    for x in (lx0 - 0.0018, lx1 + 0.0018):
        bar(mb, (x, ly + 0.0014, lz0 - 0.002), (x, ly + 0.0014, lz1 + 0.002), 0.0016)
    for z in (lz0 - 0.0018, lz1 + 0.0018):
        bar(mb, (lx0 - 0.002, ly + 0.0014, z), (lx1 + 0.002, ly + 0.0014, z), 0.0016)
    for sx in (-1, 1):
        truss_v1(mb, (sx * 0.0925, 0.109, DECK), (sx * 0.0925, 0.109, 0.094), half=0.0020, chord=0.0006, diag=0.00035,
                 step=0.0050, faces=(0, 2))
    truss_v1(mb, (-0.0925, 0.109, 0.094), (0.0925, 0.109, 0.094), half=0.0020, chord=0.0006, diag=0.00035, step=0.0050,
             faces=(0, 2))
    to_object("Stage_LEDFrame", mb, m_steel, root, closed=True)

    # ---- main truss (square box truss, 4 faces braced)
    mb = MB()
    cx = 0.146
    yf, yb = 0.008, 0.112
    zt = TOP - 0.004
    for sx in (-1, 1):
        for y in (yf, yb):
            truss_v1(mb, (sx * cx, y, DECK), (sx * cx, y, zt), faces=(0, 1, 2, 3))
            cbox(mb, (sx * cx, y, 0.0008), (0.0130, 0.0130, 0.0016))                     # base plate
            cbox(mb, (sx * cx, y, DECK + 0.0004), (0.0120, 0.0120, 0.0008))
            cbox(mb, (sx * cx, y, zt), (0.0100, 0.0100, 0.0100))                          # corner block
        truss_v1(mb, (sx * cx, yf, zt), (sx * cx, yb, zt), faces=(0, 1, 2, 3))
        truss_v1(mb, (sx * cx, yf, 0.056), (sx * cx, yb, 0.056), half=0.0025, chord=0.0007, diag=0.0005, step=0.008, faces=(0, 2))
    for y in (yf, yb):
        truss_v1(mb, (-cx, y, zt), (cx, y, zt), faces=(0, 1, 2, 3))
    for x in (-0.07, 0.0, 0.07):                                                          # roof cross trusses
        truss_v1(mb, (x, yf, zt), (x, yb, zt), half=0.0030, chord=0.0008, diag=0.0005, step=0.0085, faces=(0, 2))
    L1, L2 = (0.030, 0.100), (0.075, 0.088)
    for (ly_, lz) in (L1, L2):
        truss_v1(mb, (-cx, ly_, lz), (cx, ly_, lz), half=0.0030, chord=0.0008, diag=0.0005, step=0.008, faces=(0, 2))
        for sx in (-1, 1):
            obox(mb, (sx * cx, ly_, zt), (sx * cx, ly_, lz), 0.0009)
    to_object("Stage_Truss", mb, m_steel, root, closed=True)

    # ---- fixtures + beam empties (8 beams as v0) + light towers fixtures
    fx_pos = sorted([(-0.125, L2), (-0.105, L1), (-0.055, L2), (-0.035, L1),
                     (0.035, L1), (0.055, L2), (0.105, L1), (0.125, L2)], key=lambda t: t[0])
    mb_house, mb_lav, mb_ice = MB(), MB(), MB()
    beam_info = []
    for i, (fx, (ly_, lz)) in enumerate(fx_pos):
        sgn = -1 if fx < 0 else 1
        theta = math.radians(10 + 22 * abs(fx) / 0.125)
        phi = math.radians(8 if i % 2 == 0 else 2)
        d = Vector((sgn * math.sin(theta), -math.sin(phi), math.cos(theta) * math.cos(phi))).normalized()
        base = Vector((fx, ly_, lz + 0.0030 + 0.0017))
        obox(mb_house, Vector((fx, ly_, lz + 0.0030)), base + d * 0.0006, 0.0034)
        # yoke arms
        bar(mb_house, (fx - 0.0021, ly_, lz + 0.0032), (fx - 0.0021, ly_, lz + 0.0044), 0.0006)
        bar(mb_house, (fx + 0.0021, ly_, lz + 0.0032), (fx + 0.0021, ly_, lz + 0.0044), 0.0006)
        lens0 = base + d * 0.0006
        lens1 = lens0 + d * 0.0012
        obox(mb_lav if i % 2 == 0 else mb_ice, lens0, lens1, 0.0026)
        beam_info.append((i, lens1, d, "#B8A4F0" if i % 2 == 0 else "#A9D8E8"))
    # extra non-beam fixtures on the front lighting truss (wash bars), look dense up close
    for k in range(10):
        fx = -0.135 + 0.030 * k
        c = Vector((fx, L1[0] - 0.004, L1[1] - 0.0034))
        obox(mb_house, c, c + Vector((0, -0.0007, -0.0022)), 0.0034)
        obox(mb_lav if k % 2 == 0 else mb_ice, c + Vector((0, -0.0007, -0.0022)), c + Vector((0, -0.0010, -0.0033)), 0.0026)
    for k, x in enumerate((-0.105, -0.052, 0.0, 0.052, 0.105)):
        obox(mb_lav if k % 2 == 0 else mb_ice, (x, 0.0062, DECK + 0.0009), (x, 0.0062, DECK + 0.0013), 0.0048, 0.0016)
    for k in range(18):                                                                     # LED strips on the deck edge
        x = -0.143 + 0.0165 * k
        obox(mb_lav if k % 2 == 0 else mb_ice, (x, 0.0028, DECK + 0.0003), (x, 0.0028, DECK + 0.0006), 0.0090, 0.0006)
    # light towers
    towers = []
    for (nm, sgn) in (("LightTower_L", -1), ("LightTower_R", 1)):
        towers.append(build_tower(root, nm, sgn * 0.200, -0.040, m_steel, mb_house, mb_lav, mb_ice, sgn))
    to_object("Fixtures_Housing", mb_house, m_steel, root, closed=True)
    to_object("Fixtures_Lavender", mb_lav, m_lav, root, closed=True)
    to_object("Fixtures_Ice", mb_ice, m_ice, root, closed=True)

    beams = []
    for (i, pos, d, col) in beam_info:
        e = empty("Beam_%03d" % (i + 1), root, pos, 'SINGLE_ARROW', 0.01)
        e.rotation_mode = 'QUATERNION'
        e.rotation_quaternion = d.to_track_quat('-Z', 'Y')
        length = 4.6 + 0.2 * (i % 5)
        half_angle = 2.4 + 0.4 * (i % 4)
        e["color"] = col
        e["length"] = length
        e["width"] = half_angle
        e["dir"] = [round(d.x, 5), round(d.z, 5), round(-d.y, 5)]
        beams.append((e, d, length, half_angle, col))

    # ---- speakers: flown line arrays, subs, barrier, stairs, cables, FOH
    for (nm, sx) in (("Speakers_L", -1), ("Speakers_R", 1)):
        mb = MB()
        line_array(mb, sx * 0.1280, 0.0020, 0.1135, n=14)
        bar(mb, (sx * 0.1280 - 0.0020, 0.0040, 0.1150), (sx * 0.1280 + 0.0020, 0.0040, 0.1150), 0.0012)
        for sxx in (-1, 1):
            bar(mb, (sx * 0.1280 + sxx * 0.0022, 0.0040, 0.1150), (sx * 0.1280 + sxx * 0.0022, 0.0030, 0.1135), 0.0007)
        to_object(nm, mb, m_spk, root, closed=True)
    mb = MB()
    for sx in (-1, 1):
        for k in range(14):
            x = sx * (0.016 + 0.0070 * k)
            cbox(mb, (x, -0.0042, 0.0034), (0.0066, 0.0070, 0.0066), None)
    to_object("Subs", mb, m_spk, root, closed=True)
    build_barrier(root, m_bar)
    mb = MB()
    stairs(mb, -1, 0.040)
    stairs(mb, 1, 0.040)
    to_object("Stairs", mb, m_deck, root, closed=True)
    build_cable_runs(root, m_prop)
    build_foh(root, m_prop, m_tent)

    # ---- DJ booth, decks, figure
    zd = DECK + 0.0065
    mb = MB()
    aabox(mb, (-0.011, 0.046, zd), (0.011, 0.056, zd + 0.0105))
    to_object("DJ_Booth", mb, m_deck, root, closed=True)
    mb = MB()
    aabox(mb, (-0.0095, 0.0457, zd + 0.0020), (0.0095, 0.0459, zd + 0.0090))
    to_object("DJ_BoothLED", mb, m_ledpod, root, closed=True)
    mb = MB()
    for (x, w) in ((-0.0070, 0.0036), (-0.0030, 0.0036), (0.0030, 0.0036), (0.0070, 0.0036)):
        cbox(mb, (x, 0.0508, zd + 0.0105 + 0.0003), (w, 0.0042, 0.0006), (0.03, 0.03, 0.035, 1))
    cbox(mb, (0.0, 0.0508, zd + 0.0105 + 0.0004), (0.0028, 0.0042, 0.0008), (0.05, 0.05, 0.055, 1))
    to_object("DJ_Decks", mb, m_prop, root, closed=True)

    # ---- sails, poles, guy lines (as v0)
    mb_pole, mb_guy = MB(), MB()
    for side in (-1, 1):
        sail, (ptop, pbot) = sail_surface(side, root, m_sail)
        pb = Vector((ptop.x + side * 0.004, ptop.y, 0.0))
        ocyl(mb_pole, pb, ptop + Vector((0, 0, 0.002)), 0.0016, 0.0011, 8)
        ocyl(mb_pole, pb, pb + Vector((0, 0, 0.0008)), 0.0042, 0.0042, 8)
        anchors = [Vector((side * 0.405, -0.012, 0)), Vector((side * 0.405, 0.118, 0)), Vector((side * 0.250, 0.052, 0))]
        for a in anchors:
            bar(mb_guy, ptop, a, 0.0006)
            ocyl(mb_pole, a, a + Vector((0, 0, 0.0007)), 0.0022, 0.0022, 6)
        a2 = Vector((side * 0.282, 0.004, 0))
        bar(mb_guy, pbot, a2, 0.0006)
        ocyl(mb_pole, a2, a2 + Vector((0, 0, 0.0007)), 0.0022, 0.0022, 6)
    to_object("Poles", mb_pole, m_steel, root, closed=True)
    to_object("GuyLines", mb_guy, m_steel, root, closed=True)

    # ---- sparse life: bar tent, festoons, toilets, fences
    build_bartent(root, m_prop, m_tent, mb_warm)
    build_festoons(root, m_steel, mb_warm)
    build_toilets_fences(root, m_prop)
    to_object("Lights_Warm", mb_warm, m_warm, root, closed=True)

    # ---- people (templates, hidden by the engine) + crowd marker
    people = {}
    for k, sp in enumerate(PEOPLE_SPECS):
        ob = build_person_v1(sp["name"], root, m_person, sp)
        ob.location = (-0.45 + 0.0100 * k, -0.46, 0.0)
        people[sp["name"]] = ob
    dj = build_dj_v1(root, m_person)
    dj.location = (0.0, 0.0680, zd)
    dj.rotation_euler = (0, 0, math.pi)
    names = [sp["name"] for sp in PEOPLE_SPECS]
    weights = {"Person": 0.12, "PersonArmsUp": 0.14, "Person_01": 0.12, "Person_02": 0.12, "Person_03": 0.12,
               "Person_04": 0.12, "Person_05": 0.10, "Person_06": 0.16}
    crowd = empty("CrowdArea", root, (0.0, -0.23, 0.0), 'CUBE', 0.05)
    crowd.scale = (0.25, 0.2, 0.0005)
    crowd["width"] = 0.5
    crowd["depth"] = 0.4
    crowd["count"] = 500
    crowd["variants"] = ",".join(names)
    crowd["weights"] = ",".join("%.2f" % weights[n] for n in names)
    # keep-out zones in the ROOT's three.js frame, as "xmin,zmin,xmax,zmax;..." (z = -Y)
    crowd["aisle"] = 0.018
    crowd["exclude"] = ("-0.018,0.0,0.018,0.5;"                      # walk aisle (x = 2.0 +/- 0.018 browser), whole depth
                        "-0.065,0.24,-0.014,0.32;"                   # FOH tent
                        "-0.215,0.025,-0.185,0.055;0.185,0.025,0.215,0.055")   # light towers
    crowd["min_spacing"] = 0.0090
    return scene, root, prev, beams, people, m_person


def crowd_positions(rnd, n, root_obj):
    """Dart-throwing placement with keep-outs (preview + a reference for the engine)."""
    cw, cd = 0.5, 0.4
    ex = [(-0.018, 0.0, 0.018, 0.5), (-0.065, 0.24, -0.014, 0.32), (-0.215, 0.025, -0.185, 0.055),
          (0.185, 0.025, 0.215, 0.055)]
    pts = []
    tries = 0
    while len(pts) < n and tries < 40000:
        tries += 1
        x = rnd.uniform(-cw / 2, cw / 2) * (1.0 - 0.15 * rnd.random())
        z = 0.03 + cd * rnd.random() ** 1.35                    # denser toward the stage
        if any(a <= x <= c and b <= z <= d for (a, b, c, d) in ex):
            continue
        if any((x - px) ** 2 + (z - pz) ** 2 < 0.0090 ** 2 for (px, pz) in pts):
            continue
        pts.append((x, z))
    return pts


# =========================================================================================
# main build
# =========================================================================================
def build():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.name = "CloudscapeEvent"
    prev = bpy.data.collections.new("Preview")
    scene.collection.children.link(prev)

    # ---- materials ------------------------------------------------------------------
    m_ground = make_mat("M_Ground", (0.018, 0.036, 0.024), 0.0, 0.95, vcol=True)
    m_hills = make_mat("M_Hills", (0.011, 0.016, 0.021), 0.0, 0.95, vcol=True)
    m_lake = make_mat("M_Lake", (0.004, 0.010, 0.018), 0.0, 0.04)
    m_steel = make_mat("M_TrussSteel", (0.030, 0.034, 0.042), 0.8, 0.4)
    m_sail = make_mat("M_Sail", (0.80, 0.82, 0.86), 0.0, 0.6)
    m_deck = make_mat("M_StageDeck", (0.006, 0.006, 0.008), 0.1, 0.35)
    m_back = make_mat("M_Backdrop", (0.003, 0.003, 0.005), 0.0, 0.9)
    m_lav = make_mat("M_FixtureLavender", (0.01, 0.01, 0.01), 0.0, 0.3, emit=hexrgb("#B8A4F0"), strength=14)
    m_ice = make_mat("M_FixtureIce", (0.01, 0.01, 0.01), 0.0, 0.3, emit=hexrgb("#A9D8E8"), strength=14)
    m_led = make_mat("M_LED", (0.01, 0.01, 0.01), 0.0, 0.3, emit=hexrgb("#A9D8E8"), strength=6)
    m_person = make_mat("M_PersonNavy", (0.010, 0.013, 0.032), 0.0, 0.8)

    # ---- root -----------------------------------------------------------------------
    root = empty("CloudscapeEvent", None, browser_to_blender(*STAGE_BROWSER), 'PLAIN_AXES', 0.2)

    # ---- terrain --------------------------------------------------------------------
    build_ground(root, m_ground)
    build_hills(root, m_hills)
    build_lake(root, m_lake)

    # ---- stage deck, backdrop, speakers --------------------------------------------
    W2, D, DECK, TOP = 0.150, 0.120, 0.015, 0.120
    mb = MB()
    aabox(mb, (-W2, 0.0, 0.0), (W2, D, DECK))
    to_object("Stage_Deck", mb, m_deck, root, closed=True)
    mb = MB()
    aabox(mb, (-0.146, 0.113, DECK), (0.146, 0.1138, TOP - 0.006))
    to_object("Stage_Backdrop", mb, m_back, root, closed=True)
    mb = MB()
    for sx in (-1, 1):
        aabox(mb, (sx * 0.112 - 0.007, 0.006, DECK), (sx * 0.112 + 0.007, 0.022, DECK + 0.026))
    to_object("Stage_Speakers", mb, m_deck, root, closed=True)

    # ---- truss ----------------------------------------------------------------------
    mb = MB()
    cx = 0.146
    yf, yb = 0.008, 0.112
    zt = TOP - 0.004                       # top-rail centre line (rail top surface at TOP)
    for sx in (-1, 1):
        for y in (yf, yb):                 # four corner columns
            truss(mb, (sx * cx, y, DECK), (sx * cx, y, zt), faces=(0, 2))
        truss(mb, (sx * cx, yf, zt), (sx * cx, yb, zt), faces=(0, 2))         # side top rails
        truss(mb, (sx * cx, yf, 0.056), (sx * cx, yb, 0.056), half=0.0025, chord=0.0007,
              diag=0.0005, step=0.008, faces=(0,))                            # side rigging
    for y in (yf, yb):                     # front / back top rails
        truss(mb, (-cx, y, zt), (cx, y, zt), faces=(0, 2))
    # two lighting trusses, hung from the side rails
    L1 = (0.030, 0.100)                    # (y, z) of truss 1
    L2 = (0.075, 0.088)
    for (ly, lz) in (L1, L2):
        truss(mb, (-cx, ly, lz), (cx, ly, lz), half=0.0030, chord=0.0008, diag=0.0005, step=0.008, faces=(0, 2))
        for sx in (-1, 1):
            obox(mb, (sx * cx, ly, zt), (sx * cx, ly, lz), 0.0009)
    to_object("Stage_Truss", mb, m_steel, root, closed=True)

    # ---- fixtures + beam empties ----------------------------------------------------
    fx_pos = sorted([(-0.125, L2), (-0.105, L1), (-0.055, L2), (-0.035, L1),
                     (0.035, L1), (0.055, L2), (0.105, L1), (0.125, L2)], key=lambda t: t[0])
    mb_house, mb_lav, mb_ice = MB(), MB(), MB()
    beam_info = []
    for i, (fx, (ly, lz)) in enumerate(fx_pos):
        sgn = -1 if fx < 0 else 1
        theta = math.radians(10 + 22 * abs(fx) / 0.125)
        phi = math.radians(8 if i % 2 == 0 else 2)
        d = Vector((sgn * math.sin(theta), -math.sin(phi), math.cos(theta) * math.cos(phi))).normalized()
        base = Vector((fx, ly, lz + 0.0030 + 0.0017))          # sits on the truss top
        obox(mb_house, Vector((fx, ly, lz + 0.0030)), base + d * 0.0006, 0.0034)
        lens0 = base + d * 0.0006
        lens1 = lens0 + d * 0.0012
        obox(mb_lav if i % 2 == 0 else mb_ice, lens0, lens1, 0.0026)
        beam_info.append((i, lens1, d, "#B8A4F0" if i % 2 == 0 else "#A9D8E8"))
    # LED floor-wash pods along the deck front edge
    for k, x in enumerate((-0.105, -0.052, 0.0, 0.052, 0.105)):
        obox(mb_lav if k % 2 == 0 else mb_ice, (x, 0.0062, DECK + 0.0009), (x, 0.0062, DECK + 0.0013), 0.0048, 0.0016)
    to_object("Fixtures_Housing", mb_house, m_steel, root, closed=True)
    to_object("Fixtures_Lavender", mb_lav, m_lav, root, closed=True)
    to_object("Fixtures_Ice", mb_ice, m_ice, root, closed=True)

    beams = []
    for (i, pos, d, col) in beam_info:
        e = empty("Beam_%03d" % (i + 1), root, pos, 'SINGLE_ARROW', 0.01)
        # rotate so local -Z points along d
        e.rotation_mode = 'QUATERNION'
        e.rotation_quaternion = d.to_track_quat('-Z', 'Y')
        length = 4.6 + 0.2 * (i % 5)
        half_angle = 2.4 + 0.4 * (i % 4)
        e["color"] = col
        e["length"] = length
        e["width"] = half_angle
        # same unit vector in the root's three.js frame: blender (X,Y,Z) -> (X, Z, -Y)
        e["dir"] = [round(d.x, 5), round(d.z, 5), round(-d.y, 5)]
        beams.append((e, d, length, half_angle, col))

    # ---- DJ booth + figure ----------------------------------------------------------
    mb = MB()
    aabox(mb, (-0.011, 0.046, DECK), (0.011, 0.056, DECK + 0.0105))
    to_object("DJ_Booth", mb, m_deck, root, closed=True)
    mb = MB()
    aabox(mb, (-0.0095, 0.0457, DECK + 0.0020), (0.0095, 0.0459, DECK + 0.0090))
    booth_led = to_object("DJ_BoothLED", mb, m_led, root, closed=True)

    # ---- sails, poles, guy lines ----------------------------------------------------
    mb_pole, mb_guy = MB(), MB()
    for side in (-1, 1):
        sail, (ptop, pbot) = sail_surface(side, root, m_sail)
        pb = Vector((ptop.x + side * 0.004, ptop.y, 0.0))
        ocyl(mb_pole, pb, ptop + Vector((0, 0, 0.002)), 0.0016, 0.0011, 6)
        ocyl(mb_pole, pb, pb + Vector((0, 0, 0.0008)), 0.0042, 0.0042, 8)               # base plate
        anchors = [Vector((side * 0.405, -0.012, 0)), Vector((side * 0.405, 0.118, 0)),
                   Vector((side * 0.250, 0.052, 0))]
        for a in anchors:
            obox(mb_guy, ptop, a, 0.0006)
            ocyl(mb_pole, a, a + Vector((0, 0, 0.0007)), 0.0022, 0.0022, 6)
        a2 = Vector((side * 0.282, 0.004, 0))
        obox(mb_guy, pbot, a2, 0.0006)
        ocyl(mb_pole, a2, a2 + Vector((0, 0, 0.0007)), 0.0022, 0.0022, 6)
    to_object("Poles", mb_pole, m_steel, root, closed=True)
    to_object("GuyLines", mb_guy, m_steel, root, closed=True)

    # ---- people templates, crowd marker --------------------------------------------
    person = build_person("Person", root, m_person, False)
    person.location = (-0.45, -0.46, 0.0)
    pup = build_person("PersonArmsUp", root, m_person, True)
    pup.location = (-0.42, -0.46, 0.0)
    dj = bpy.data.objects.new("DJ_Figure", person.data)          # linked copy of Person's mesh
    scene.collection.objects.link(dj)
    dj.parent = root
    dj.location = (0.0, 0.066, DECK)
    dj.rotation_euler = (0, 0, math.pi)                          # faces the audience (-Y)
    crowd = empty("CrowdArea", root, (0.0, -0.23, 0.0), 'CUBE', 0.05)
    crowd.scale = (0.25, 0.2, 0.0005)                            # 0.5 x 0.4 footprint in the viewport
    crowd["width"] = 0.5
    crowd["depth"] = 0.4
    crowd["count"] = 300

    return scene, root, prev, beams, person, pup, m_person


# =========================================================================================
# preview-only scene dressing (never exported)
# =========================================================================================
def make_camera(name, prev, browser_pos, target_local, fov_v, scene):
    cd = bpy.data.cameras.new(name)
    cd.sensor_fit = 'VERTICAL'
    cd.sensor_height = 24.0
    cd.lens = 12.0 / math.tan(math.radians(fov_v) / 2)
    cd.clip_start, cd.clip_end = 0.0015, 500.0
    ob = bpy.data.objects.new(name, cd)
    prev.objects.link(ob)
    pos = browser_to_blender(*browser_pos)
    tgt = browser_to_blender(*STAGE_BROWSER) + Vector(target_local)
    ob.location = pos
    ob.rotation_euler = (tgt - pos).to_track_quat('-Z', 'Y').to_euler()
    return ob


def preview_setup(scene, root, prev, beams, person, pup, m_person):
    rnd = random.Random(1234)
    # --- world: dim blue-hour gradient
    w = bpy.data.worlds.new("PreviewWorld")
    scene.world = w
    nt = w.node_tree
    nt.nodes.clear()
    tc = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    mr = nt.nodes.new("ShaderNodeMapRange")
    mr.inputs["From Min"].default_value = -0.05
    mr.inputs["From Max"].default_value = 0.55
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].position = 0.0
    ramp.color_ramp.elements[0].color = (0.13, 0.10, 0.30, 1)      # lavender-blue horizon glow
    ramp.color_ramp.elements[1].position = 1.0
    ramp.color_ramp.elements[1].color = (0.004, 0.007, 0.022, 1)     # deep zenith
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Strength"].default_value = 1.0
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(tc.outputs["Object"], sep.inputs["Vector"])
    nt.links.new(sep.outputs["Z"], mr.inputs["Value"])
    nt.links.new(mr.outputs["Result"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], bg.inputs["Color"])
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])

    # --- lights (preview only)
    def light(name, kind, loc, energy, color, size=None, rot=None):
        ld = bpy.data.lights.new(name, kind)
        ld.energy = energy
        ld.color = color
        if size is not None and hasattr(ld, "size"):
            ld.size = size
        ob = bpy.data.objects.new(name, ld)
        prev.objects.link(ob)
        ob.location = loc
        if rot:
            ob.rotation_euler = rot
        return ob
    sx, sy, sz = browser_to_blender(*STAGE_BROWSER)
    light("Moon", 'SUN', (0, 0, 10), 0.45, (0.55, 0.62, 1.0), rot=(math.radians(55), 0, math.radians(200)))
    # lavender / ice washes in front of the stage, aimed back at the crowd and ground
    # Area lights shine along their local -Z. rot_x = -75 deg -> toward -Y (the crowd), slightly down;
    # rot_x = +75 deg -> toward +Y (the stage), slightly down.
    light("WashL", 'AREA', (sx - 0.07, sy + 0.02, sz + 0.07), 3.0, (0.72, 0.64, 0.94), size=0.08,
          rot=(math.radians(-75), 0, math.radians(8)))
    light("WashR", 'AREA', (sx + 0.07, sy + 0.02, sz + 0.07), 3.0, (0.66, 0.85, 0.91), size=0.08,
          rot=(math.radians(-75), 0, math.radians(-8)))
    light("StageFill", 'AREA', (sx, sy - 0.07, sz + 0.07), 0.6, (0.70, 0.66, 0.95), size=0.12,
          rot=(math.radians(75), 0, 0))

    # --- translucent beam cones (preview only), one per Beam_### empty
    bm_mat = {}
    for hexcol in ("#B8A4F0", "#A9D8E8"):
        m = bpy.data.materials.new("PV_Beam_" + hexcol[1:])
        try:
            m.use_nodes = True
        except Exception:
            pass
        n = m.node_tree
        n.nodes.clear()
        o = n.nodes.new("ShaderNodeOutputMaterial")
        tr = n.nodes.new("ShaderNodeBsdfTransparent")
        em = n.nodes.new("ShaderNodeEmission")
        em.inputs["Color"].default_value = (*hexrgb(hexcol), 1)
        em.inputs["Strength"].default_value = 1.6
        mix = n.nodes.new("ShaderNodeMixShader")
        tcn = n.nodes.new("ShaderNodeTexCoord")
        sp = n.nodes.new("ShaderNodeSeparateXYZ")
        mul = n.nodes.new("ShaderNodeMath")
        mul.operation = 'POWER'
        mul.inputs[1].default_value = 1.0
        mul2 = n.nodes.new("ShaderNodeMath")
        mul2.operation = 'MULTIPLY'
        mul2.inputs[1].default_value = 0.16
        n.links.new(tcn.outputs["Generated"], sp.inputs["Vector"])
        n.links.new(sp.outputs["Z"], mul.inputs[0])
        n.links.new(mul.outputs["Value"], mul2.inputs[0])
        n.links.new(mul2.outputs["Value"], mix.inputs["Fac"])
        n.links.new(tr.outputs["BSDF"], mix.inputs[1])
        n.links.new(em.outputs["Emission"], mix.inputs[2])
        n.links.new(mix.outputs["Shader"], o.inputs["Surface"])
        for attr, val in (("surface_render_method", 'BLENDED'), ("blend_method", 'BLEND')):
            try:
                setattr(m, attr, val)
            except Exception:
                pass
        bm_mat[hexcol] = m
    bpy.context.view_layer.update()
    for (e, d, length, half, col) in beams:
        mb = MB()
        rad = length * math.tan(math.radians(half))
        mb.vert((0, 0, 0))
        N = 14
        for k in range(N):
            a = 2 * math.pi * k / N
            mb.vert((rad * math.cos(a), rad * math.sin(a), -length))
        for k in range(N):
            mb.face(0, 1 + k, 1 + (k + 1) % N)
        cone = to_object("PV_" + e.name, mb, bm_mat[col], None, collection=prev)
        cone.matrix_world = e.matrix_world.copy()
        cone.visible_shadow = False

    if V1:
        preview_crowd_v1(prev, root, person, rnd)
    else:
        # --- preview crowd: 300 persons from the two shared meshes (never parented to root)
        crowd_ob = bpy.data.objects["CrowdArea"]
        cw = crowd_ob["width"]
        cd = crowd_ob["depth"]
        base = root.matrix_world
        for k in range(int(crowd_ob["count"])):
            lx = rnd.uniform(-cw / 2, cw / 2)
            ly = rnd.uniform(-0.03 - cd, -0.03)
            src = pup if rnd.random() < 0.22 else person
            ob = bpy.data.objects.new("PV_Person_%03d" % k, src.data)
            prev.objects.link(ob)
            s = rnd.uniform(0.93, 1.07)
            yaw = rnd.uniform(-0.45, 0.45)
            loc = base @ Vector((lx, ly, 0.0))
            ob.location = loc
            ob.rotation_euler = (0, 0, yaw)
            ob.scale = (s, s, s * rnd.uniform(0.95, 1.05))


    # --- cameras
    make_camera("Preview_Reveal", prev, (2.4, -2.4, -51.0), (0.0, 0.06, 0.0), 60.0, scene)
    make_camera("Preview_Arrival", prev, (2.0, GROUND_Y_BROWSER + 0.017, -61.5), (0.0, 0.0, 0.055), 62.0, scene)
    make_camera("Preview_Stage", prev, (2.35, -5.62, -61.0), (-0.03, 0.06, 0.055), 38.0, scene)
    if V1:
        make_camera("Preview_Walk", prev, (2.0, GROUND_Y_BROWSER + 0.017, -61.92), (0.0, 0.07, 0.045), 62.0, scene)


def render_previews(scene):
    os.makedirs(RENDER_DIR, exist_ok=True)
    r = scene.render
    try:
        r.engine = 'BLENDER_EEVEE'       # temporary override for the previews
    except TypeError as ex:
        print("engine", ex)
    r.resolution_x, r.resolution_y, r.resolution_percentage = 1280, 720, 100
    r.film_transparent = False
    r.image_settings.file_format = 'PNG'
    try:
        scene.eevee.taa_render_samples = 24
    except Exception:
        pass
    try:
        scene.view_settings.view_transform = 'AgX'
        scene.view_settings.exposure = 0.0
    except Exception:
        pass
    shots = [("Preview_Reveal", "preview-reveal.png"), ("Preview_Arrival", "preview-arrival.png"),
             ("Preview_Stage", "preview-stage.png")]
    if V1:
        shots.insert(2, ("Preview_Walk", "preview-walk.png"))
    for cam, fn in shots:
        scene.camera = bpy.data.objects[cam]
        r.filepath = os.path.join(RENDER_DIR, fn)
        bpy.ops.render.render(write_still=True)
        print("rendered", r.filepath)
    scene.camera = bpy.data.objects["Preview_Reveal"]


# =========================================================================================
# v1 previews (never exported)
# =========================================================================================
def preview_crowd_v1(prev, root, people, rnd):
    crowd_ob = bpy.data.objects["CrowdArea"]
    names = crowd_ob["variants"].split(",")
    ws = [float(w) for w in crowd_ob["weights"].split(",")]
    pts = crowd_positions(rnd, int(crowd_ob["count"]), root)
    base = root.matrix_world
    for k, (x, z) in enumerate(pts):
        nm = rnd.choices(names, ws)[0]
        ob = bpy.data.objects.new("PV_Person_%03d" % k, people[nm].data)
        prev.objects.link(ob)
        s = rnd.uniform(0.97, 1.04)
        ob.location = base @ Vector((x, -z, 0.0))
        ob.rotation_euler = (0, 0, rnd.uniform(-0.55, 0.55))
        ob.scale = (s, s, s)
    for p in people.values():
        p.hide_render = True


def make_turnaround(scene, root, prev, people):
    """Closed grey studio box far off to the side of the venue; returns (objs, camera, row centre)."""
    S = root.matrix_world @ Vector((30.0, -5.0, 0.35))
    row = []
    mats = {}
    g = bpy.data.materials.new("PV_Studio")
    try:
        g.use_nodes = True
    except Exception:
        pass
    next(n for n in g.node_tree.nodes if n.type == "BSDF_PRINCIPLED").inputs["Base Color"].default_value = (0.20, 0.205, 0.22, 1)
    g.use_backface_culling = False
    mb = MB()
    hx, hy, hz = 0.085, 0.100, 0.052
    cbox(mb, (0, 0, (hz - 0.004) / 2), (2 * hx, 2 * hy, hz + 0.004))
    box = to_object("PV_StudioBox", mb, g, None, collection=prev)
    box.location = S
    box.visible_shadow = True
    objs = [box]
    names = list(people.keys())
    for i, nm in enumerate(names):
        ob = bpy.data.objects.new("PV_TA_" + nm, people[nm].data)
        prev.objects.link(ob)
        ob.location = S + Vector(((i - (len(names) - 1) / 2) * 0.0115, 0.0, 0.0))
        ob.hide_render = False
        row.append(ob)
        objs.append(ob)
    lights = []

    def L(name, pos, energy, col, size, aim):
        ld = bpy.data.lights.new(name, 'AREA')
        ld.energy = energy
        ld.color = col
        ld.size = size
        o = bpy.data.objects.new(name, ld)
        prev.objects.link(o)
        o.location = S + Vector(pos)
        o.rotation_euler = (Vector(aim) - Vector(pos)).to_track_quat('-Z', 'Y').to_euler()
        lights.append(o)
    L("TA_Key", (-0.05, 0.075, 0.040), 0.45, (1.0, 0.96, 0.9), 0.05, (0, 0, 0.010))
    L("TA_Fill", (0.06, 0.07, 0.025), 0.22, (0.8, 0.88, 1.0), 0.06, (0, 0, 0.010))
    L("TA_Rim", (0.0, -0.07, 0.045), 0.40, (0.85, 0.8, 1.0), 0.05, (0, 0, 0.010))
    cd = bpy.data.cameras.new("PV_TA_Cam")
    cd.type = 'ORTHO'
    cd.ortho_scale = 0.118
    cd.clip_start, cd.clip_end = 0.001, 5.0
    cam = bpy.data.objects.new("PV_TA_Cam", cd)
    prev.objects.link(cam)
    cam.location = S + Vector((0, 0.09, 0.0188))
    cam.rotation_euler = (math.radians(90), 0, math.radians(180))
    return row, cam, lights, objs


def render_turnaround(scene, row, cam):
    r = scene.render
    old = (r.resolution_x, r.resolution_y)
    r.resolution_x, r.resolution_y = 1600, 540
    scene.camera = cam
    for view, yaw in (("front", 0.0), ("side", -math.pi / 2), ("back", math.pi)):
        for ob in row:
            ob.rotation_euler = (0, 0, yaw)
        r.filepath = os.path.join(RENDER_DIR, "_ta_%s.png" % view)
        bpy.ops.render.render(write_still=True)
        print("rendered", r.filepath)
    r.resolution_x, r.resolution_y = old
    # stack with Pillow when available (Blender's python has none: done by the caller script otherwise)


def render_previews_ta(scene, row, cam):
    r = scene.render
    try:
        r.engine = 'BLENDER_EEVEE'
    except TypeError as ex:
        print("engine", ex)
    r.resolution_percentage = 100
    r.film_transparent = False
    r.image_settings.file_format = 'PNG'
    try:
        scene.eevee.taa_render_samples = 24
        scene.view_settings.view_transform = 'AgX'
    except Exception:
        pass
    os.makedirs(RENDER_DIR, exist_ok=True)
    render_turnaround(scene, row, cam)


def v0_walk_render():
    """Render the walk view from the READ-ONLY v0 blend, for the v0-vs-v1 comparison (saves nothing)."""
    v0 = os.path.join(PROJ, "blender", "Cloudscape-Event.blend")
    bpy.ops.wm.open_mainfile(filepath=v0)
    scene = bpy.context.scene
    prev = bpy.data.collections["Preview"]
    cam = make_camera("Preview_Walk", prev, (2.0, GROUND_Y_BROWSER + 0.017, -61.92), (0.0, 0.07, 0.045), 62.0, scene)
    r = scene.render
    r.engine = 'BLENDER_EEVEE'
    r.resolution_x, r.resolution_y, r.resolution_percentage = 1280, 720, 100
    r.image_settings.file_format = 'PNG'
    scene.eevee.taa_render_samples = 24
    scene.view_settings.view_transform = 'AgX'
    scene.camera = cam
    os.makedirs(RENDER_DIR, exist_ok=True)
    r.filepath = os.path.join(RENDER_DIR, "_v0-walk.png")
    bpy.ops.render.render(write_still=True)
    print("rendered", r.filepath)


# =========================================================================================
# export / verify
# =========================================================================================
def export_glb(root):
    os.makedirs(os.path.dirname(GLB_PATH), exist_ok=True)
    bpy.ops.object.select_all(action='DESELECT')
    objs = [root] + list(root.children_recursive)
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = root
    kw = dict(filepath=GLB_PATH, export_format='GLB', use_selection=True, export_cameras=False,
              export_lights=False, export_extras=True, export_yup=True, export_apply=True,
              export_materials='EXPORT', export_vertex_color='MATERIAL', export_animations=False,
              export_texcoords=True, export_normals=True, export_tangents=False)
    props = bpy.ops.export_scene.gltf.get_rna_type().properties
    kw = {k: v for k, v in kw.items() if k in props}
    bpy.ops.export_scene.gltf(**kw)
    print("exported", GLB_PATH, os.path.getsize(GLB_PATH), "bytes")


def read_glb_json(path):
    with open(path, "rb") as f:
        magic, ver, length = struct.unpack("<4sII", f.read(12))
        clen, ctype = struct.unpack("<II", f.read(8))
        return json.loads(f.read(clen).decode("utf8"))


def qrot(q, v):
    x, y, z, w = q
    u = Vector((x, y, z))
    vv = Vector(v)
    return 2 * u.dot(vv) * u + (w * w - u.dot(u)) * vv + 2 * w * u.cross(vv)


def verify():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    print("== VERIFY", GLB_PATH, os.path.getsize(GLB_PATH), "bytes")
    j = read_glb_json(GLB_PATH)
    print("glTF nodes (three.js frame, local to parent):")
    for i, n in enumerate(j["nodes"]):
        print("  ", i, n.get("name"), "T", [round(t, 4) for t in n.get("translation", [])],
              "R", [round(t, 4) for t in n.get("rotation", [])], "S", n.get("scale", ""),
              "extras", n.get("extras", ""), "children", n.get("children", ""))
    for n in j["nodes"]:
        if n.get("name", "").startswith("Beam_"):
            d = qrot(n["rotation"], (0, -1, 0))
            print("  beam", n["name"], "local -Y ->", [round(c, 4) for c in d], "extras dir", n["extras"]["dir"],
                  "tilt deg", round(math.degrees(math.acos(max(-1, min(1, d.y)))), 1))
    for m in j["materials"]:
        print("  material", m["name"], json.dumps({k: v for k, v in m.items() if k != "name"})[:200])
    for me in j["meshes"]:
        print("  mesh", me["name"], list(me["primitives"][0]["attributes"].keys()))
    bpy.ops.import_scene.gltf(filepath=GLB_PATH)
    tris = 0
    print("imported objects:")
    dg = bpy.context.evaluated_depsgraph_get()
    for o in bpy.data.objects:
        t = 0
        if o.type == 'MESH':
            o.data.calc_loop_triangles()
            t = len(o.data.loop_triangles)
            tris += t
        print("   %-22s %-6s tris=%6d  world=%s" % (o.name, o.type, t, tuple(round(c, 4) for c in o.matrix_world.translation)))
    print("TOTAL triangles:", tris)
    # Person triangles separately
    for o in bpy.data.objects:
        if o.name.startswith("Person") and o.type == 'MESH':
            o.data.calc_loop_triangles()
            print("   person", o.name, "tris", len(o.data.loop_triangles), "height_m", round(o.dimensions.z * 100, 3))
    rt = next(o for o in bpy.data.objects if o.name.startswith("CloudscapeEvent"))
    p = rt.matrix_world.translation
    print("root imported Blender pos", tuple(p), "-> browser (x,y,z) =", (round(p.x, 4), round(p.z, 4), round(-p.y, 4)))


if __name__ == "__main__":
    if "--verify" in ARGS:
        verify()
    elif "--v0-walk" in ARGS:
        v0_walk_render()
    elif V1:
        scene, root, prev, beams, people, m_person = build_v1()
        bpy.context.view_layer.update()
        export_glb(root)                                  # export BEFORE preview-only dressing
        preview_setup(scene, root, prev, beams, people, None, m_person)
        os.makedirs(os.path.dirname(BLEND_PATH), exist_ok=True)
        scene.camera = bpy.data.objects["Preview_Reveal"]
        row, tcam, tlights, tobjs = make_turnaround(scene, root, prev, people)
        bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH, compress=True)
        print("saved", BLEND_PATH, os.path.getsize(BLEND_PATH), "bytes")
        if "--no-render" not in ARGS:
            only_ta = "--only-ta" in ARGS
            others = [o for o in bpy.data.objects if o.name.startswith("PV_") and o not in tobjs and o != tcam]
            venue_lights = [o for o in bpy.data.objects if o.type == 'LIGHT' and o not in tlights]
            for o in others + venue_lights:               # turnaround: only the studio is rendered
                o.hide_render = True
            render_previews_ta(scene, row, tcam)
            for o in others + venue_lights:
                o.hide_render = False
            for o in tlights + tobjs + [tcam]:
                o.hide_render = True
            for p in people.values():
                p.hide_render = True
            if not only_ta:
                render_previews(scene)
    else:
        scene, root, prev, beams, person, pup, m_person = build()
        bpy.context.view_layer.update()
        export_glb(root)                                  # export BEFORE preview-only dressing
        preview_setup(scene, root, prev, beams, person, pup, m_person)
        os.makedirs(os.path.dirname(BLEND_PATH), exist_ok=True)
        scene.camera = bpy.data.objects["Preview_Reveal"]
        bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH, compress=True)
        print("saved", BLEND_PATH, os.path.getsize(BLEND_PATH), "bytes")
        if "--no-render" not in ARGS:
            render_previews(scene)
