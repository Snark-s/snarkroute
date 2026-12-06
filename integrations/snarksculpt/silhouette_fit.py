"""SnarkSculpt 0.2: bounded multi-view silhouette fitting in Blender.
CPU only, no model calls. Fixed orthographic cameras. Binary foreground masks,
not arbitrary RGB reference interpretation. Never modifies the input mesh file.
"""
import sys, json, math, time
from pathlib import Path
import bpy
import numpy as np
sys.path.insert(0,str(Path(__file__).resolve().parent))
import prototype as core

VIEWS={"front":(0,1),"right":(1,1),"back":(0,-1),"left":(1,-1)}
SIZE=128
def raster(vertices,triangles,axis,sign,center,span):
    xy=(vertices[:,[axis,2]]-center[[axis,2]])*(SIZE-1)/span+(SIZE-1)/2
    if sign<0:xy[:,0]=SIZE-1-xy[:,0]
    mask=np.zeros((SIZE,SIZE),bool)
    for p in xy[triangles]:
        lo=np.maximum(np.floor(p.min(axis=0)).astype(int),0)
        hi=np.minimum(np.ceil(p.max(axis=0)).astype(int),SIZE-1)
        if np.any(lo>hi):continue
        a,b=p[1]-p[0],p[2]-p[0];det=a[0]*b[1]-a[1]*b[0]
        if abs(det)<1e-10:continue
        y,x=np.mgrid[lo[1]:hi[1]+1,lo[0]:hi[0]+1];x=x-p[0,0];y=y-p[0,1]
        u=(x*b[1]-y*b[0])/det;v=(a[0]*y-a[1]*x)/det
        mask[lo[1]:hi[1]+1,lo[0]:hi[0]+1]|=(u>=-1e-7)&(v>=-1e-7)&(u+v<=1+1e-7)
    return mask
def masks(v,t,c,s,names):
    return {n:raster(v,t,*VIEWS[n],c,s) for n in names}
def score(a,b):
    return {n:float(np.count_nonzero(a[n]&b[n])/max(1,np.count_nonzero(a[n]|b[n]))) for n in b}
def mean(d):return sum(d.values())/len(d)
def png(mask,path):
    rgba=np.ones((SIZE,SIZE,4),np.float32);rgba[:,:,:3]=mask[:,:,None]
    im=bpy.data.images.new("silhouette",width=SIZE,height=SIZE,alpha=True)
    im.pixels.foreach_set(rgba.ravel());im.filepath_raw=str(path);im.file_format="PNG";im.save();bpy.data.images.remove(im)
def read_mask(p):
    if not p.is_file() or p.resolve()!=p or p.stat().st_size>4*1024*1024:raise ValueError("Missing/redirected/oversized mask: "+p.name)
    im=bpy.data.images.load(str(p),check_existing=False)
    try:
        if tuple(im.size)!=(SIZE,SIZE):raise ValueError("Masks must be 128x128")
        rgba=np.array(im.pixels[:]).reshape(SIZE,SIZE,4)
        a=rgba[:,:,3]
        mask=a>.5 if np.min(a)<.05 else rgba[:,:,:3].mean(axis=2)>.5
        if mask.sum()<20 or mask.sum()>SIZE*SIZE*.9:raise ValueError("Invalid foreground area")
        if mask[0,:].any() or mask[-1,:].any() or mask[:,0].any() or mask[:,-1].any():raise ValueError("Foreground clipped at mask edge")
        return mask
    finally:bpy.data.images.remove(im)
def extents(mask):
    idx=np.arange(SIZE)[None,:]
    return np.where(mask,idx,SIZE).min(1),np.where(mask,idx,-1).max(1)
def proposal(v,current,target,c,span):
    delta=np.zeros_like(v);weights=np.zeros_like(v)
    pixel=span/(SIZE-1)
    for name,ref in target.items():
        axis,sign=VIEWS[name]
        # Compare row/column silhouettes near the contour. Ignore disconnected
        # interior holes in the proposal; IoU evaluates the entire binary mask.
        xy=(v[:,[axis,2]]-c[[axis,2]])/pixel+(SIZE-1)/2
        if sign<0:xy[:,0]=SIZE-1-xy[:,0]
        for k,world,sgn in [(0,axis,sign),(1,2,1)]:
            m=current[name] if k==0 else current[name].T
            r=ref if k==0 else ref.T
            lo,hi=extents(m);rl,rh=extents(r)
            row=np.clip(np.rint(xy[:,1-k]).astype(int),0,SIZE-1)
            x=xy[:,k];valid=(hi[row]>=lo[row])&(rh[row]>=rl[row])
            for cur,dst in [(lo,rl),(hi,rh)]:
                w=np.maximum(0,1-np.abs(x-cur[row])/9)**2*valid
                correction=np.clip(dst[row]-cur[row],-10,10)*pixel*sgn
                delta[:,world]+=correction*w;weights[:,world]+=w
    return delta/np.maximum(weights,1)
def coords(o):return np.array([x.co[:] for x in o.data.vertices],dtype=np.float64)
def setcoords(o,v):
    o.data.vertices.foreach_set("co",v.astype(np.float32).ravel());o.data.update()
def export(o,out):
    bpy.ops.object.select_all(action="DESELECT");o.select_set(True);bpy.context.view_layer.objects.active=o
    bpy.ops.wm.stl_export(filepath=str(out/"model.stl"),export_selected_objects=True)
    bpy.ops.export_scene.gltf(filepath=str(out/"model.glb"),export_format="GLB",use_selection=True)
def main():
    args=sys.argv[sys.argv.index("--")+1:]
    if len(args)!=2 or args[1] not in {"smoke","fit"}:raise ValueError("Expected <job> smoke|fit")
    path=core.job_dir(args[0]);smoke=args[1]=="smoke"
    if smoke:cfg={"center":[0,0,0],"span":3.4,"iterations":5,"views":["front","right","back","left"]}
    else:
        p=path/"fit.json"
        if p.resolve()!=p or p.stat().st_size>16384:raise ValueError("Invalid fit config")
        cfg=json.loads(p.read_text(encoding="utf8"))
    center=np.array(core.vector(cfg["center"],"center"));span=core.bounded(cfg["span"],.001,10000,"span")
    count=cfg.get("iterations",5)
    if type(count)!=int or not 1<=count<=12:raise ValueError("iterations 1..12")
    names=cfg["views"]
    if not isinstance(names,list) or not 1<=len(names)<=4 or len(set(names))!=len(names) or any(x not in VIEWS for x in names):raise ValueError("Invalid views")
    if not smoke and "input" in cfg:
        import re
        name=cfg["input"]
        if not isinstance(name,str) or not re.fullmatch(r"[A-Za-z0-9_-]+\.blend",name):raise ValueError("Use a local BLEND filename")
        p=path/name
        if p.resolve()!=p or p.stat().st_size>100*1024*1024:raise ValueError("Invalid input")
        bpy.ops.wm.open_mainfile(filepath=str(p),load_ui=False,use_scripts=False);o=core.mesh()
        if o.modifiers or o.data.shape_keys or any(abs(float(o.matrix_world[i][j])-(1 if i==j else 0))>1e-5 for i in range(4) for j in range(4)):raise ValueError("Apply transforms and modifiers, remove shape keys first")
    else:o=core.create()
    o.data.calc_loop_triangles()
    t=np.array([x.vertices[:] for x in o.data.loop_triangles])
    v=coords(o)
    if len(v)>12000 or len(t)>24000 or not len(t):raise ValueError("Mesh limit: 12000 vertices, 24000 triangles")
    if np.max(np.abs(v-center))>span*.48:raise ValueError("Input outside fixed camera frame")
    if smoke:
        desired=v.copy();desired[:,0]*=1.24;desired[:,1]*=.82;desired[:,2]*=1.10
        desired[:,0]+=0.14*np.exp(-((desired[:,2]-.42)/.42)**2)*np.sign(desired[:,0])
        target=masks(desired,t,center,span,names)
    else:target={n:read_mask(path/(n+"-mask.png")) for n in names}
    versions=[int(p.name[4:]) for p in path.glob("fit-*") if p.is_dir() and p.name[4:].isdigit()]
    out=path/("fit-%04d"%(max(versions,default=0)+1));out.mkdir()
    start=time.monotonic()
    before=core.metrics(o);bpy.ops.wm.save_as_mainfile(filepath=str(out/"before.blend"))
    current=masks(v,t,center,span,names);initial=score(current,target);best=mean(initial)
    history=[{"iteration":0,"iou":best,"views":initial}]
    for n in names:png(target[n],out/("target-"+n+".png"));png(current[n],out/("before-"+n+".png"))
    for i in range(1,count+1):
        if (path/"cancel.flag").exists() or time.monotonic()-start>90:break
        if best>=.98:break
        d=proposal(v,current,target,center,span)
        candidate=v+d*.8
        if np.max(np.abs(candidate-center))>span*.48:break
        cm=masks(candidate,t,center,span,names);scores=score(cm,target);value=mean(scores)
        if value<=best+1e-5:
            history.append({"iteration":i,"iou":value,"accepted":False,"reason":"no improvement; rollback"})
            break
        setcoords(o,candidate);m=core.metrics(o)
        if m["nonmanifold_edges"]>before["nonmanifold_edges"] or m["volume"]<=0:
            setcoords(o,v);history.append({"iteration":i,"accepted":False,"reason":"mesh regression; rollback"});break
        v=candidate;current=cm;best=value
        history.append({"iteration":i,"iou":best,"views":scores,"accepted":True})
        bpy.ops.wm.save_as_mainfile(filepath=str(out/("step-%02d.blend"%i)))
        print("FIT_STEP="+json.dumps(history[-1]),flush=True)
    setcoords(o,v);after=core.metrics(o)
    for n in names:png(current[n],out/("after-"+n+".png"))
    bpy.ops.wm.save_as_mainfile(filepath=str(out/"after.blend"));export(o,out)
    report={"backend":"silhouette_geometric_fit","synthetic_target":smoke,"vision_llm":False,"camera":{"center":center.tolist(),"span":span,"size":SIZE},"before_iou":mean(initial),"after_iou":best,"before":before,"after":after,"history":history,"elapsed_seconds":time.monotonic()-start}
    (out/"report.json").write_text(json.dumps(report,indent=2),encoding="utf8")
    print("SNARKSCULPT_FIT="+json.dumps(report),flush=True)
    if smoke and best<mean(initial)+.015:raise RuntimeError("Smoke failed: improvement below threshold")
if __name__=="__main__":main()
