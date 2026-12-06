import type { FastifyInstance,FastifyRequest } from "fastify";
import { agentOpsInstance } from "../agent-ops";
import { resolveHttpIdentity } from "./agent-ops";
import { opsContext } from "../agent-ops/context";
import { snarksculptStatus,snarksculptRun,snarksculptArtifact,snarksculptPrepare,sculptModes,sculptArtifacts,type SculptMode } from "../services/snarksculpt-workshop";
async function owner(request:FastifyRequest){
 const ops=await agentOpsInstance();if(!ops)return false;
 try{return resolveHttpIdentity(ops,request).kind==="owner";}catch{return false;}
}
export function registerSnarksculptRoutes(app:FastifyInstance){
 app.get("/api/workshop/snarksculpt/status",async()=>snarksculptStatus());
 app.post<{Body:{mode:"plan"|"fit";input:unknown}}>("/api/workshop/snarksculpt/prepare",{bodyLimit:1000000},async(request,reply)=>{
  if(!await owner(request))return reply.code(403).send({error:"Owner session required"});
  try{const mode=request.body?.mode;if(mode!=="plan"&&mode!=="fit")throw Error("Unsupported operation");return await snarksculptPrepare(mode,request.body.input);}
  catch(e){return reply.code(400).send({error:e instanceof Error?e.message:String(e)});}
 });
 app.post<{Body:{mode:SculptMode;job?:string}}>("/api/workshop/snarksculpt/run",async(request,reply)=>{
  if(!await owner(request))return reply.code(403).send({error:"Owner session required"});
  try{return await opsContext.run({origin:"owner",agentId:"owner"},()=>snarksculptRun(request.body?.mode,request.body?.job));}
  catch(e){return reply.code(400).send({error:e instanceof Error?e.message:String(e)});}
 });
 app.get<{Params:{job:string;revision:string;file:string}}>("/api/workshop/snarksculpt/artifact/:job/:revision/:file",async(request,reply)=>{
  if(!await owner(request))return reply.code(403).send({error:"Owner session required"});
  try{const {job,revision,file}=request.params;const allowed=sculptArtifacts.find(f=>f===file);if(!allowed)return reply.code(404).send({error:"Unknown artifact"});
   const data=await snarksculptArtifact(job,revision,allowed);
   return reply.header("Content-Disposition","attachment; filename="+allowed).type(allowed.endsWith(".png")?"image/png":allowed.endsWith(".json")?"application/json":"application/octet-stream").send(data);
  }catch{return reply.code(404).send({error:"Artifact unavailable"});}
 });
}
