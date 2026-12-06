"""SnarkSculpt CPU prototype. Deterministic geometric brushes, NOT Blender native sculpt operators.
Run using Blender background with --disable-autoexec and --threads 2.
One JSON plan in a job directory; immutable numbered checkpoints; no network.
"""
import bpy, bmesh, json, math, sys, re
from pathlib import Path
from mathutils import Vector
import numpy as np

ROOT=Path(__file__).resolve().parent/"workspace"
def bounded(value,lo,hi,label):
    if isinstance(value,bool) or not isinstance(value,(int,float)) or not math.isfinite(value) or not lo<=value<=hi:
        raise ValueError("Invalid "+label)
    return float(value)
def vector(v,label):
    if not isinstance(v,list) or len(v)!=3: raise ValueError(label+" must have 3 components")
    return Vector([bounded(x,-10000,10000,label) for x in v])
def job_dir(name):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}",name): raise ValueError("Invalid job name")
    ROOT.mkdir(exist_ok=True)
    p=ROOT/name
    p.mkdir(exist_ok=True)
    if p.resolve()!=p or ROOT.resolve()!=ROOT: raise ValueError("Redirected path")
    return p
def mesh():
    meshes=[o for o in bpy.context.scene.objects if o.type=="MESH"]
    if len(meshes)!=1: raise ValueError("Expected exactly one mesh")
    o=meshes[0]
    if len(o.data.vertices)>250000: raise ValueError("Vertex limit exceeded")
    bpy.context.view_layer.objects.active=o
    return o
def create():
    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.object.delete(use_global=False)
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=5,radius=1)
    o=bpy.context.object
    o.name="SnarkSculpt"
    return o
def stroke(o,s):
    kind=s.get("kind")
    if kind not in {"inflate","subtract","grab","smooth","flatten"}: raise ValueError("Unsupported brush")
    c=vector(s["center"],"center"); r=bounded(s["radius"],0.001,10000,"radius")
    strength=bounded(s.get("strength",0.15),0,1,"strength")
    delta=vector(s.get("delta",[0,0,0]),"delta")
    if delta.length>r: raise ValueError("Grab delta exceeds radius")
    axis=vector(s.get("normal",[0,0,1]),"normal")
    if axis.length<1e-6: raise ValueError("Zero normal")
    axis.normalize()
    symmetry=s.get("symmetry",False)
    if not isinstance(symmetry,bool): raise ValueError("Invalid symmetry")
    bm=bmesh.new();bm.from_mesh(o.data);bm.verts.ensure_lookup_table();bm.normal_update()
    original=[v.co.copy() for v in bm.verts]
    targets=[]
    for v in bm.verts:
        p=original[v.index]; normal=v.normal.copy()
        variants=[(c,delta,axis)]
        if symmetry:
            variants.append((Vector((-c.x,c.y,c.z)),Vector((-delta.x,delta.y,delta.z)),Vector((-axis.x,axis.y,axis.z))))
        center,d,n=min(variants,key=lambda q:(p-q[0]).length_squared)
        t=(p-center).length/r
        if t>=1: targets.append(p);continue
        w=(1-t*t)**2*strength
        if kind=="inflate": offset=normal*r*w
        elif kind=="subtract": offset=-normal*r*w
        elif kind=="grab": offset=d*w
        elif kind=="flatten": offset=-n*(p-center).dot(n)*w
        else:
            neighbors=[original[e.other_vert(v).index] for e in v.link_edges]
            offset=(sum(neighbors,Vector((0,0,0)))/len(neighbors)-p)*w if neighbors else Vector()
        targets.append(p+offset)
    for v,p in zip(bm.verts,targets):v.co=p
    bm.normal_update();bm.to_mesh(o.data);bm.free();o.data.update()
def metrics(o):
    bm=bmesh.new();bm.from_mesh(o.data)
    report={"vertices":len(bm.verts),"faces":len(bm.faces),"nonmanifold_edges":sum(not e.is_manifold for e in bm.edges),"volume":abs(bm.calc_volume(signed=True)),"bounds":[[min(v.co[i] for v in bm.verts),max(v.co[i] for v in bm.verts)] for i in range(3)]}
    bm.free();return report
def previews(o,out):
    # CPU orthographic triangle z-buffer; identical framing in all views, no GPU render.
    size=256
    o.data.calc_loop_triangles()
    verts=np.array([v.co[:] for v in o.data.vertices],dtype=float)
    center=(verts.max(axis=0)+verts.min(axis=0))/2
    scale=max(np.ptp(verts,axis=0).max(),1e-5)*1.25
    triangles=np.array([t.vertices[:] for t in o.data.loop_triangles])
    if len(triangles)>100000:raise ValueError("Preview triangle limit")
    for name,view,right in [("front",(0,-1,0),(1,0,0)),("right",(1,0,0),(0,1,0)),("back",(0,1,0),(-1,0,0)),("left",(-1,0,0),(0,-1,0))]:
        view=np.asarray(view);right=np.asarray(right);up=np.array([0,0,1])
        v=verts-center
        xy=np.column_stack((v@right,v@up))/scale*size+(size-1)/2
        z=v@view
        depth=np.full((size,size),-np.inf);rgba=np.ones((size,size,4),dtype=np.float32);rgba[:,:,:3]=.12
        light=view*.8+up*.6
        for tri in triangles:
            p=xy[tri];d=z[tri];x0,y0=np.maximum(np.floor(p.min(axis=0)).astype(int),0);x1,y1=np.minimum(np.ceil(p.max(axis=0)).astype(int),size-1)
            if x0>x1 or y0>y1:continue
            a,b=p[1]-p[0],p[2]-p[0];den=a[0]*b[1]-a[1]*b[0]
            if abs(den)<1e-9:continue
            yy,xx=np.mgrid[y0:y1+1,x0:x1+1];dx=xx-p[0,0];dy=yy-p[0,1]
            u=(dx*b[1]-dy*b[0])/den;w=(a[0]*dy-a[1]*dx)/den
            zz=d[0]+u*(d[1]-d[0])+w*(d[2]-d[0])
            buf=depth[y0:y1+1,x0:x1+1];mask=(u>=-1e-7)&(w>=-1e-7)&(u+w<=1+1e-7)&(zz>buf)
            if not mask.any():continue
            n=np.cross(verts[tri[1]]-verts[tri[0]],verts[tri[2]]-verts[tri[0]]);n=n/max(np.linalg.norm(n),1e-12)
            shade=.3+.65*max(0,float(n@light))
            buf[mask]=zz[mask];rgba[y0:y1+1,x0:x1+1,:3][mask]=np.array([.85,.74,.60])*shade
        image=bpy.data.images.new("preview",width=size,height=size,alpha=True)
        image.pixels.foreach_set(rgba.ravel());image.filepath_raw=str(out/(name+".png"));image.file_format="PNG";image.save();bpy.data.images.remove(image)
def main():
    args=sys.argv[sys.argv.index("--")+1:]
    if len(args)!=2:raise ValueError("Expected job name and operation: smoke or plan")
    path=job_dir(args[0]);op=args[1]
    if op=="smoke":
        plan={"strokes":[{"kind":"inflate","center":[0,-.9,.3],"radius":.55,"strength":.4,"symmetry":True},{"kind":"grab","center":[.65,-.65,.25],"radius":.5,"delta":[.12,-.12,.1],"strength":.7,"symmetry":True},{"kind":"smooth","center":[0,-1,.3],"radius":.35,"strength":.25}]}
    elif op=="plan":
        inp=path/"plan.json"
        if inp.resolve()!=inp or inp.stat().st_size>65536:raise ValueError("Invalid plan")
        plan=json.loads(inp.read_text(encoding="utf-8"))
    else:raise ValueError("Unknown operation")
    strokes=plan["strokes"]
    if not isinstance(strokes,list) or len(strokes)>128:raise ValueError("Stroke limit")
    # A new revision directory avoids overwriting prior results even after an error.
    versions=[int(p.name[4:]) for p in path.glob("rev-*") if p.is_dir() and p.name[4:].isdigit()]
    out=path/("rev-%04d"%(max(versions,default=0)+1));out.mkdir()
    if "input" in plan:
        name=plan["input"]
        if not isinstance(name,str) or not re.fullmatch(r"[A-Za-z0-9_-]+\.blend",name):raise ValueError("Input must be a local BLEND filename")
        src=path/name
        if src.resolve()!=src or src.stat().st_size>100*1024*1024:raise ValueError("Invalid BLEND")
        bpy.ops.wm.open_mainfile(filepath=str(src),load_ui=False,use_scripts=False)
        o=mesh()
    else:o=create()
    before=metrics(o);bpy.ops.wm.save_as_mainfile(filepath=str(out/"before.blend"))
    for s in strokes:stroke(o,s)
    after=metrics(o)
    if after["nonmanifold_edges"]>before["nonmanifold_edges"]:raise ValueError("Nonmanifold regression")
    bpy.ops.wm.save_as_mainfile(filepath=str(out/"after.blend"))
    previews(o,out)
    bpy.ops.object.select_all(action="DESELECT");o.select_set(True);bpy.context.view_layer.objects.active=o
    if hasattr(bpy.ops.wm,"stl_export"):bpy.ops.wm.stl_export(filepath=str(out/"model.stl"),export_selected_objects=True)
    else:bpy.ops.export_mesh.stl(filepath=str(out/"model.stl"),use_selection=True)
    bpy.ops.export_scene.gltf(filepath=str(out/"model.glb"),export_format="GLB",use_selection=True)
    report={"backend":"geometric_fallback","before":before,"after":after,"strokes":len(strokes),"directory":str(out),"autonomous_vision":False}
    (out/"report.json").write_text(json.dumps(report,indent=2),encoding="utf-8")
    print("SNARKSCULPT_RESULT="+json.dumps(report),flush=True)
if __name__=="__main__":main()
