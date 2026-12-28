"""Example consumer of resolved Panel models, not a general Spatial renderer.
Run in Blender with --factory-startup. See docs/spatial.md for both modes.
"""
import base64
import json
import math
import sys
import tempfile
from math import cos, pi, sin, tau
from pathlib import Path

import bpy
from mathutils import Vector


def cloth(rgb):
    mat = bpy.data.materials.new('Dye ' + bytes(rgb).hex())
    if not mat.node_tree:
        mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get('Principled BSDF')
    color = (pow((x / 255 + .055) / 1.055, 2.4) if x > 10 else x / 3294.6 for x in rgb)
    bsdf.inputs['Base Color'].default_value = (*color, 1)
    bsdf.inputs['Roughness'].default_value = .84
    bsdf.inputs['Sheen Weight'].default_value = .16
    return mat


def surface(name, rings, material, parent, cap=False):
    n = len(rings[0])
    faces = []
    for row in range(len(rings) - 1):
        for i in range(n):
            a, b = row * n + i, row * n + (i + 1) % n
            faces.append((a, b, b + n, a + n))
    vertices = [p for ring in rings for p in ring]
    if cap:
        faces.append(tuple(range(len(vertices) - n, len(vertices))))
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    if mesh.validate():
        raise ValueError('Invalid mesh for ' + name)
    mesh.update()
    mesh.polygons.foreach_set('use_smooth', [True] * len(mesh.polygons))
    part = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(part)
    part.parent = parent
    mesh.materials.append(material)
    return part


def panel(model):
    band, crown = model['parts']
    if (model['version'] != 1 or band['kind'] != 'OvalBand' or crown['kind'] != 'GatheredShell'
            or crown['parent'] != band['id'] or crown['creases'] or band['args']['aspect'] != 1):
        raise ValueError('Only circular Panel with one uncreased shell is supported')
    b, c = band['args'], crown['args']
    count = c['panels']
    if not (isinstance(count, int) and 1 <= count <= 64):
        raise ValueError('Bad panel count')
    root = bpy.data.objects.new(model['name'], None)
    bpy.context.collection.objects.link(root)
    # Local construction in mm. Bake the mm-to-m scale into the root transform.
    root.scale = (.001,) * 3
    dye = cloth(model['dye'])
    radius = b['cut'] / tau
    angles = [i * tau / (count * 32) for i in range(count * 32)]

    def rim(a):
        return -b['front'] * sin(a) + b['wave'] * cos(2 * a)

    def ring(z, dr):
        return [((radius + dr) * cos(a), (radius + dr) * sin(a), rim(a) + z) for a in angles]

    height, gauge = b['height'], b['gauge']
    profile = [(0, -gauge), (0, -.7), (.6, 0), (1.4, 0), (2, -.6), (2.5, 0),
               (height - 3, 0), (height - 2.5, -.6), (height - 2, 0), (height, 0)]
    surface(band['id'], [ring(z, dr) for z, dr in profile], dye, root)

    def shell(a, t):
        # Preview convention: meridians gather into the upper band and
        # converge at the crown. Narrow indentations mark the panel seams.
        lift = sin(t * pi / 2)
        seam = ((1 + cos(count * a)) / 2) ** 7
        bulge = c['fullness'] * sin(pi * t) * (1 - t) * (1 - .35 * cos(count * a))
        r = (radius + bulge - 3.5 * seam * sin(pi * t)) * cos(t * pi / 2)
        z = height + rim(a) * (1 - lift) + c['lift'] * lift - 2.4 * seam * sin(pi * t)
        return (r * cos(a) + c['offsetX'] * lift, r * sin(a) + c['offsetY'] * lift - c['lean'] * lift**2, z)

    rows = [[shell(a, i / 48) for a in angles] for i in range(48)]
    surface(crown['id'], rows, dye, root, cap=True)
    return root


def sheet(data, dest):
    candidates = data['candidates']
    if data['kind'] != 'SpatialBracket' or not 1 <= len(candidates) <= 16:
        raise ValueError('Expected a bracket with 1..16 attempts')
    columns = min(4, len(candidates))
    rows = math.ceil(len(candidates) / columns)
    width, height = columns * 360, rows * 272
    labels = []
    for i, item in enumerate(candidates):
        col, row = i % columns, i // columns
        label = 'REJECTED'
        if item['status'] == 'accepted':
            model = item['model']
            root = panel(model)
            root.rotation_euler = (-1.08, 0, .38)
            root.location = ((col * 360 + 180 - width / 2) / 1200, (height / 2 - row * 272 - 144) / 1200, 0)
            band, shell = [part['args'] for part in model['parts']]
            label = f"{band['height']:g} / {shell['lift']:g} mm     {shell['panels']:d} panels     #{bytes(model['dye']).hex().upper()}"
        labels.append(f'<text x="{col * 360 + 18}" y="{row * 272 + 244}"><tspan font-weight="bold">{item["index"]:02d}</tspan>     {label}</text>')
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 10
    scene.cycles.use_denoising = True
    scene.render.film_transparent = True
    scene.render.resolution_x, scene.render.resolution_y = width * 2, height * 2
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    scene.world = bpy.data.worlds.new("Studio")
    scene.world.color = (.32, .32, .32)
    bpy.ops.object.camera_add(location=(0, 0, 3))
    scene.camera = bpy.context.object
    scene.camera.data.type = 'ORTHO'
    scene.camera.data.ortho_scale = max(width, height) / 1200
    # Directional lights keep the illumination independent of grid position.
    for position, power in [((-1.6, 2.5, 3.2), 3.2), ((2, 1, 1.5), 1.1)]:
        bpy.ops.object.light_add(type='SUN', location=position)
        light = bpy.context.object
        light.rotation_euler = (-Vector(position)).to_track_quat('-Z', 'Y').to_euler()
        light.data.energy = power
        light.data.angle = .35
    with tempfile.TemporaryDirectory() as tmp:
        image = Path(tmp) / 'render.png'
        scene.render.filepath = str(image)
        bpy.ops.render.render(write_still=True)
        encoded = base64.b64encode(image.read_bytes()).decode('ascii')
    lines = ''.join(f'M0 {y}h{width}' for y in range(0, height + 1, 272))
    lines += ''.join(f'M{x} 0v{height}' for x in range(360, width, 360))
    parent = f"From #{int(data['history'][-1]['index']):02d}   /   " if data['history'] else ''
    with dest.open('x') as out:
        out.write(f'''<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{width+88}" height="{height+184}" font-family="sans-serif" fill="#242724">
<rect width="100%" height="100%" fill="#f8f7f2"/>
<text x="44" y="42" font-family="monospace" font-size="14" letter-spacing="2">SPECKL    /    SPATIAL</text>
<text x="42" y="91" font-size="40" font-weight="bold">Panel studies</text>
<text x="{width+44}" y="88" text-anchor="end" font-size="16">{parent}Seed {int(data['seed'])}   /   {len(candidates)} candidates</text>
<g transform="translate(44 122)" font-size="12.5" font-family="monospace" xml:space="preserve">
<path stroke="#d9d8cf" fill="none" d="{lines}"/>
<image width="{width}" height="{height}" xlink:href="data:image/png;base64,{encoded}"/>
{''.join(labels)}
</g>
<text x="44" y="{height+159}" font-size="15">Candidate     /     Band height &amp; crown lift     /     Panel count     /     Dye</text>
<text x="{width+44}" y="{height+159}" text-anchor="end" font-size="15">Concept preview</text></svg>''')


src, dest = map(Path, sys.argv[sys.argv.index('--') + 1:])
if dest.exists():
    raise FileExistsError(dest)
bpy.ops.wm.read_factory_settings(use_empty=True)
data = json.loads(src.read_text())
if dest.suffix == '.svg':
    sheet(data, dest)
elif dest.suffix == '.glb':
    panel(data)
    if 'FINISHED' not in bpy.ops.export_scene.gltf(filepath=str(dest), export_format='GLB'):
        raise RuntimeError('GLB export failed')
else:
    raise ValueError('Expected .svg for a sheet or .glb for a replayed model')
