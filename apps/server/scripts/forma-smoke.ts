import { formaGenerate } from "../src/services/forma-workshop";
import { stat } from "node:fs/promises";
const r=await formaGenerate('units("mm")\nflange = box(30,20,4) | cut(cyl(4,10))',"stl");
if(!r.observation.ok||!r.observation.parts.flange.watertight||r.observation.parts.flange.non_manifold_edges!==0||!r.preview.startsWith("iVBOR")||(await stat(r.path)).size<84)throw Error("Forma smoke failed");
console.log(JSON.stringify({ok:true,path:r.path,observation:r.observation.text}));
