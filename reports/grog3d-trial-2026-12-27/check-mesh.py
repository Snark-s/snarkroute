# Grog3D · проверка мешей в целевом DCC (шаг 4 плана, критерии приёмки по ориентации, UV и PBR).
#
# Запускается локально, на компьютере Мастерской, установленным Blender — результатам
# испытания для этого не нужен арендованный GPU:
#
#   "C:/Program Files/Blender Foundation/Blender 5.2/blender.exe" --background \
#       --python check-mesh.py -- out/single_repaired.ply out/single_textured.glb
#
# Печатает JSON: ориентация (какой поворот нужен, чтобы «верх» стал Z+), габариты и единицы,
# нормали, UV-слои, каналы PBR и размеры текстур, доля негерметичных/вырожденных мест,
# счётчики для сравнения двух прогонов. Ничего не сохраняет и не правит.
import json
import math
import os
import sys

import bpy  # noqa: F401  (доступен только внутри Blender)


def fresh():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def load(path: str):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".ply":
        bpy.ops.wm.ply_import(filepath=path)
    elif ext == ".glb" or ext == ".gltf":
        bpy.ops.import_scene.gltf(filepath=path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=path)
    else:
        raise SystemExit(f"не умею открывать {ext}")
    return [o for o in bpy.context.scene.objects if o.type == "MESH"]


def up_axis_guess(objs):
    """Grog3D отдаёт меши в системе опорной камеры (OpenCV: +x вправо, +y вниз, +z вперёд).
    Для сцены это значит, что «пол» лежит перпендикулярно Y, а не Z, как ждёт Blender.
    Считаем гистограмму нормалей и называем ось, вдоль которой собран «пол»."""
    hist = {"x": 0.0, "y": 0.0, "z": 0.0}
    for o in objs:
        mesh = o.data
        mesh.calc_loop_triangles()
        for poly in mesh.polygons:
            n = poly.normal
            area = poly.area
            hist["x"] += abs(n.x) * area
            hist["y"] += abs(n.y) * area
            hist["z"] += abs(n.z) * area
    total = sum(hist.values()) or 1.0
    ranked = sorted(hist.items(), key=lambda kv: -kv[1])
    return {"dominant_normal_axis": ranked[0][0],
            "share": round(ranked[0][1] / total, 3),
            "histogram": {k: round(v / total, 3) for k, v in hist.items()},
            "blender_up_is_z": True,
            "rotation_needed_deg": {"x": -90.0} if ranked[0][0] == "y" else {}}


def pbr(objs):
    out = []
    for o in objs:
        for slot in o.material_slots:
            m = slot.material
            if not m or not m.use_nodes:
                continue
            bsdf = next((n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if not bsdf:
                out.append({"material": m.name, "principled": False})
                continue
            channels = {}
            for key in ("Base Color", "Metallic", "Roughness", "Normal", "Emission Color", "Alpha"):
                sock = bsdf.inputs.get(key)
                if not sock:
                    continue
                if sock.is_linked:
                    src = sock.links[0].from_node
                    img = getattr(src, "image", None)
                    while img is None and src.inputs:
                        linked = [i for i in src.inputs if i.is_linked]
                        if not linked:
                            break
                        src = linked[0].links[0].from_node
                        img = getattr(src, "image", None)
                    channels[key] = {"linked": True,
                                     "image": img.name if img else None,
                                     "size": list(img.size) if img else None,
                                     "colorspace": img.colorspace_settings.name if img else None}
                else:
                    value = sock.default_value
                    channels[key] = {"linked": False,
                                     "value": list(value) if hasattr(value, "__len__") else round(float(value), 4)}
            out.append({"material": m.name, "principled": True, "channels": channels})
    return out


def report(path: str) -> dict:
    fresh()
    objs = load(path)
    verts = sum(len(o.data.vertices) for o in objs)
    faces = sum(len(o.data.polygons) for o in objs)
    uv_layers = {o.name: [l.name for l in o.data.uv_layers] for o in objs}
    loose, degenerate = 0, 0
    bbox_min = [math.inf] * 3
    bbox_max = [-math.inf] * 3
    for o in objs:
        mesh = o.data
        used = {i for p in mesh.polygons for i in p.vertices} | {i for e in mesh.edges for i in e.vertices}
        loose += len(mesh.vertices) - len(used)
        degenerate += sum(1 for p in mesh.polygons if p.area <= 1e-12)
        for v in mesh.vertices:
            world = o.matrix_world @ v.co
            for i in range(3):
                bbox_min[i] = min(bbox_min[i], world[i])
                bbox_max[i] = max(bbox_max[i], world[i])
    size = [round(bbox_max[i] - bbox_min[i], 4) for i in range(3)] if verts else []
    return {
        "file": path,
        "bytes": os.path.getsize(path),
        "objects": len(objs),
        "vertices": verts,
        "faces": faces,
        "bbox_size": size,
        "bbox_min": [round(v, 4) for v in bbox_min] if verts else [],
        "units_note": "единицы VGGT-Omega: масштаб метрический лишь настолько, насколько метрична оценка VGGT (docs/USAGE.md)",
        "uv_layers": uv_layers,
        "uv_present": all(bool(v) for v in uv_layers.values()) if uv_layers else False,
        "loose_vertices": loose,
        "degenerate_faces": degenerate,
        "orientation": up_axis_guess(objs) if verts else {},
        "materials": pbr(objs),
    }


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    if not argv:
        raise SystemExit("нужен хотя бы один файл (.ply/.glb)")
    reports = [report(p) for p in argv]
    # Межкадровые скачки (шаг 5 плана): сравнение соседних прогонов по габаритам и счётчикам.
    deltas = []
    for a, b in zip(reports, reports[1:]):
        if a["bbox_size"] and b["bbox_size"]:
            deltas.append({
                "pair": [a["file"], b["file"]],
                "bbox_rel_delta": [round(abs(x - y) / max(abs(x), 1e-9), 4) for x, y in zip(a["bbox_size"], b["bbox_size"])],
                "faces_rel_delta": round(abs(a["faces"] - b["faces"]) / max(a["faces"], 1), 4),
                "vertices_rel_delta": round(abs(a["vertices"] - b["vertices"]) / max(a["vertices"], 1), 4),
            })
    print("<<<GROG3D-MESH-REPORT")
    print(json.dumps({"reports": reports, "deltas": deltas}, ensure_ascii=False, indent=1))
    print("GROG3D-MESH-REPORT>>>")


main()
