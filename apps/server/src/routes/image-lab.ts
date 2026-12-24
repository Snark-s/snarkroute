import type { FastifyInstance,FastifyRequest } from "fastify";
import { IMAGE_LAB_OPERATIONS, runImageLab, type ImageLabRunInput } from "../services/image-lab";
import { agentOpsInstance } from "../agent-ops";
import { resolveHttpIdentity } from "./agent-ops";
import { snarkcomputeStatus } from "../services/snarkcompute-workshop";
import { inspectCloudImageLab,prepareCloudImageLab,parseCloudImageLab,readCloudImageLabResult,chooseImageLabPlacement } from "../services/snarkcompute-image-lab";
import { inspectVideoProxy,prepareVideoProxy,parseVideoProxy,readVideoProxyResult } from "../services/portable-video";
import { choosePortablePlacement } from "../services/portable-compute";
type VideoInput={dataBase64:string;profile:string;placement:"local"|"auto"|"cloud";allowCloudTransfer?:boolean};
type DispatchInput=ImageLabRunInput & {placement:"auto"|"cloud";allowCloudTransfer:boolean};
async function owner(request:FastifyRequest){
 const ops=await agentOpsInstance();
 if(!ops)return null;
 const identity=resolveHttpIdentity(ops,request);
 return identity.kind==="owner"&&identity.id==="owner"?{ops,identity}:null;
}
export function registerImageLabRoutes(app:FastifyInstance){
 app.get("/api/image-lab/catalog",async()=>({operations:IMAGE_LAB_OPERATIONS,provider:"cpu"}));
 app.post<{Body:ImageLabRunInput}>("/api/image-lab/run",{bodyLimit:36*1024*1024},async(request,reply)=>{
  const paid=Array.isArray(request.body?.operations)&&request.body.operations.some(o=>o?.id==="banana");
  if(paid&&!await owner(request))return reply.code(403).send({error:"Платная операция: нужна сессия владельца Мастерской."});
  try{return await runImageLab(request.body,{allowPaid:paid});}catch(e){return reply.code(422).send({error:e instanceof Error?e.message:String(e)});}
 });
 app.post<{Body:DispatchInput}>("/api/image-lab/dispatch",{bodyLimit:12*1024*1024},async(request,reply)=>{
  try{
   const auth=await owner(request);if(!auth)return reply.code(403).send({error:"Нужна авторизованная сессия владельца Мастерской."});
   const body=request.body;
   if(!body||!["auto","cloud"].includes(body.placement)||body.allowCloudTransfer!==true)return reply.code(400).send({error:"Явно разреши передачу выбранного изображения."});
   const {job,bytes}=await inspectCloudImageLab(body);
   const [cloud,status]=await Promise.all([snarkcomputeStatus(),auth.ops.status()]);
   const placement=chooseImageLabPlacement({requested:body.placement,allowCloudTransfer:true,cloudReady:cloud.imageLabReady,pixels:job.width*job.height,inputBytes:bytes.length,operations:job.operations,localFreeMiB:status.resources?.memory.freeMiB,localBusy:status.mode.mode==="owner_busy"||status.ownerActivity.busy||status.leases.some(l=>l.class==="heavy")});
   if(placement.node==="unavailable")return reply.code(503).send({error:placement.reason});
   if(placement.node==="local")return {...await runImageLab(body),node:"local",placementReason:placement.reason};
   const {spec}=await prepareCloudImageLab(body);
   const {task}=await auth.ops.tasks.submit(auth.identity,spec);
   return reply.code(202).send({node:"cloud",taskId:task.id,state:task.state,placementReason:placement.reason});
  }catch(e){return reply.code(422).send({error:e instanceof Error?e.message:"Обработка не началась"});}
 });
 app.post<{Body:VideoInput}>("/api/image-lab/video/dispatch",{bodyLimit:90*1024*1024},async(request,reply)=>{
  try{
   const auth=await owner(request);if(!auth)return reply.code(403).send({error:"Нужна сессия владельца."});
   const body=request.body;
   if(!body||!["local","auto","cloud"].includes(body.placement))return reply.code(400).send({error:"Выбери вычислительный узел."});
   const {bytes}=inspectVideoProxy(body);
   const [cloud,status]=await Promise.all([body.placement==="local"||body.allowCloudTransfer!==true?Promise.resolve({videoProxyReady:false,videoTransferMaxBytes:8*1024*1024}):snarkcomputeStatus(),auth.ops.status()]);
   const placement=choosePortablePlacement({recipe:"video-proxy/v1",requested:body.placement,allowCloudTransfer:body.allowCloudTransfer===true,cloudReady:cloud.videoProxyReady,cloudMaxBytes:cloud.videoTransferMaxBytes,inputBytes:bytes.length,computeHeavy:true,localFreeMiB:status.resources?.memory.freeMiB,localBusy:status.mode.mode==="owner_busy"||status.ownerActivity.busy||status.leases.some(l=>l.class==="heavy")});
   if(placement.node==="unavailable")return reply.code(503).send({error:placement.reason});
   const {spec}=await prepareVideoProxy(body,placement.node);
   const {task}=await auth.ops.tasks.submit(auth.identity,spec);
   return reply.code(202).send({node:placement.node,taskId:task.id,state:task.state,placementReason:placement.reason});
  }catch(e){return reply.code(422).send({error:e instanceof Error?e.message:"Прокси не запущен"});}
 });
 app.get<{Params:{taskId:string}}>("/api/image-lab/video/:taskId",async(request,reply)=>{
  try{
   const auth=await owner(request);if(!auth)return reply.code(403).send({error:"Нужна сессия владельца."});
   const task=auth.ops.tasks.get(request.params.taskId);
   if(!task||task.agentId!=="owner"||!["snarkcompute_cpu","portable_cpu_local"].includes(task.spec.executor??"")||!task.spec.idempotencyKey?.startsWith("video-proxy-")||!task.spec.workspace)return reply.code(404).send({error:"Задание не найдено"});
   const state={taskId:task.id,state:task.state,reason:task.reason,node:task.spec.executor==="snarkcompute_cpu"?"cloud":"local"};
   if(task.state!=="verified")return state;
   return {...state,...await readVideoProxyResult(task.spec.workspace,parseVideoProxy(JSON.parse(task.spec.inputs?.[0]??"null")))};
  }catch(e){return reply.code(422).send({error:e instanceof Error?e.message:"Результат недоступен"});}
 });
 app.get<{Params:{taskId:string}}>("/api/image-lab/cloud/:taskId",async(request,reply)=>{
  try{
   const auth=await owner(request);if(!auth)return reply.code(403).send({error:"Нужна авторизованная сессия владельца."});
   const task=auth.ops.tasks.get(request.params.taskId);
   if(!task||task.agentId!=="owner"||task.spec.executor!=="snarkcompute_cpu"||!task.spec.idempotencyKey?.startsWith("image-lab-cloud-")||!task.spec.workspace)return reply.code(404).send({error:"Задание не найдено"});
   const state={taskId:task.id,state:task.state,reason:task.reason,node:"cloud"};
   if(task.state!=="verified")return state;
   const job=parseCloudImageLab(JSON.parse(task.spec.inputs?.[0]??"null"));
   return {...state,...await readCloudImageLabResult(task.spec.workspace,job)};
  }catch(e){return reply.code(422).send({error:e instanceof Error?e.message:"Результат недоступен"});}
 });
}
