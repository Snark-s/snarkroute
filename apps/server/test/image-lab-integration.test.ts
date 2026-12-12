import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe,it,expect,vi} from "vitest";
import sharp from "sharp";
describe("Image Lab integration",()=>{
 it("uses one engine in API and Living Canvas, chains results and preserves original",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"image-lab-test-"));
  vi.stubEnv("APP_MODE","local");vi.stubEnv("SNARKROUTE_NO_LISTEN","1");vi.stubEnv("SNARKROUTE_LIBRARY_PATH",dir);vi.stubEnv("SNARKROUTE_CANVAS_ACTIONS_PATH",join(dir,"actions"));
  const {buildServer}=await import("../src/index");const app=buildServer();
  try{
    const png=await sharp({create:{width:9,height:9,channels:3,background:{r:30,g:60,b:90}}}).png().toBuffer();
    const catalog=await app.inject({method:"GET",url:"/api/image-lab/catalog"});expect(catalog.statusCode).toBe(200);
    const actions=await app.inject({method:"GET",url:"/api/nodes/canvas-actions?surface=livingCanvas"});expect(actions.json().actions).toEqual(expect.arrayContaining([expect.objectContaining({id:"image-lab.invert"})]));
    const direct=await app.inject({method:"POST",url:"/api/image-lab/run",payload:{dataBase64:"data:image/png;base64,"+png.toString("base64"),operations:[{id:"invert"},{id:"invert"}]}});expect(direct.statusCode).toBe(200);
    const original=await app.inject({method:"POST",url:"/api/libraries/current/import-image",payload:{filename:"Source.png",dataBase64:png.toString("base64"),dropX:0,dropY:0,width:320,height:240}});expect(original.statusCode).toBe(200);
    const source=original.json().nodes[0].manifest.id;
    const first=await app.inject({method:"POST",url:"/api/libraries/current/nodes/"+source+"/canvas-actions/image-lab.invert/run",payload:{x:350,y:0}});expect(first.statusCode,first.body).toBe(200);
    const middle=first.json().nodes.find((n:any)=>n.manifest.id!==source).manifest.id;
    const second=await app.inject({method:"POST",url:"/api/libraries/current/nodes/"+middle+"/canvas-actions/image-lab.invert/run",payload:{x:700,y:0}});expect(second.statusCode,second.body).toBe(200);
    expect(second.json().canvas.nodes).toHaveLength(3);
    expect(second.json().canvas.edges).toEqual(expect.arrayContaining([expect.objectContaining({fromNodeId:source,toNodeId:middle,actionId:"image-lab.invert"}),expect.objectContaining({fromNodeId:middle,actionId:"image-lab.invert"})]));
  }finally{await app.close();vi.unstubAllEnvs();await rm(dir,{recursive:true,force:true});}
 });
});
