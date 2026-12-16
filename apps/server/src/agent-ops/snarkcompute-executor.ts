/** Deterministic remote CPU executor. The shared AgentOps queue owns admission,
 * durable attempts, workspace locks, cost accounting and acceptance.
 * No shell, arbitrary URLs or automatic upload of existing owner assets. */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { snarkcomputeStatus } from "../services/snarkcompute-workshop";
import { parseCloudImageLab,loadApprovedImageLabInput,type CloudImageLabJob } from "../services/snarkcompute-image-lab";
import { parseVideoProxy, loadApprovedVideo, verifyVideoMetadata, runLocalVideoProxy, type VideoProxyJob } from "../services/portable-video";
import { transferVideo, INLINE_LIMIT } from "../services/snarkcompute-transfer";
import type { ExecutorAdapter, ExecutorProfile, ExecutorRunContext, ExecutorOutcome, ExecutorProbe } from "./executors";

const RUNTIME = "https://snarks-snarkcompute.ms.fun/jobs";
const MAX = 8 * 1024 * 1024;
export const SNARKCOMPUTE_ID = "snarkcompute_cpu";
type Mesh = { op: "mesh_box"; size: number[]; format: "obj" | "stl" };
type Image = { op: "image_convert" | "image_resize"; synthetic: true; format: "png" | "jpeg" | "webp"; width?: number; height?: number };
export type ComputeJob = Mesh | Image | CloudImageLabJob | VideoProxyJob;

export function parseComputeJob(input: string): ComputeJob {
  const x = JSON.parse(input);
  if (!x || typeof x !== "object" || Array.isArray(x)) throw Error("Expected a structured job");
  if (x.op === "video_proxy") return parseVideoProxy(x);
  if (x.op === "image_lab") return parseCloudImageLab(x);
  if (x.op === "mesh_box") {
    if (Object.keys(x).some(k => !["op","size","format"].includes(k)) || !["obj","stl"].includes(x.format) || !Array.isArray(x.size) || x.size.length !== 3 || !x.size.every((n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0.001 && n <= 10000)) throw Error("Invalid mesh job");
    return x as Mesh;
  }
  if (x.op !== "image_convert" && x.op !== "image_resize") throw Error("Unsupported operation");
  // Until the existing owner-authorized asset transfer contract is wired,
  // only an image generated locally by this adapter may leave the computer.
  if (x.synthetic !== true || !["png","jpeg","webp"].includes(x.format)) throw Error("Only synthetic images are currently approved for cloud transfer");
  const resize = x.op === "image_resize";
  if (Object.keys(x).some(k => !(resize ? ["op","synthetic","format","width","height"] : ["op","synthetic","format"]).includes(k))) throw Error("Unexpected image job field");
  if (resize && ![x.width,x.height].every(n => Number.isInteger(n) && n >= 1 && n <= 4096)) throw Error("Invalid dimensions");
  return x as Image;
}

function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const value of b) { c ^= value; for (let k=0;k<8;k++) c=(c>>>1)^((c&1)?0xedb88320:0); }
  return (c^0xffffffff)>>>0;
}
function chunk(tag: string, data: Buffer): Buffer {
  const body=Buffer.concat([Buffer.from(tag),data]);
  const size=Buffer.alloc(4);size.writeUInt32BE(data.length);
  const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(body));
  return Buffer.concat([size,body,crc]);
}
export function syntheticPng(): Buffer {
  const w=32,h=16;
  const header=Buffer.alloc(13);header.writeUInt32BE(w,0);header.writeUInt32BE(h,4);header[8]=8;header[9]=2;
  const raw=Buffer.alloc(h*(1+w*3));
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*(1+w*3)+1+x*3;raw[p]=x*8;raw[p+1]=y*16;raw[p+2]=127;}
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk("IHDR",header),chunk("IDAT",deflateSync(raw)),chunk("IEND",Buffer.alloc(0))]);
}
export function verifyComputeResult(job: ComputeJob, result: any) {
  if (!result || result.ok !== true || result.op !== job.op || typeof result.data !== "string" || result.data.length > Math.ceil(MAX/3)*4 || !/^[a-f0-9]{64}$/.test(result.sha256 ?? "") || !Number.isFinite(result.seconds) || result.seconds < 0) throw Error("Invalid worker response");
  const bytes=Buffer.from(result.data,"base64");
  const sha256=createHash("sha256").update(bytes).digest("hex");
  if(bytes.length===0||bytes.length>MAX||sha256!==result.sha256||bytes.toString("base64")!==result.data) throw Error("Artifact integrity failure");
  const mime=job.op==="mesh_box"?"model/"+job.format:job.op==="video_proxy"?"video/mp4":"image/"+job.format;
  if(result.mime!==mime) throw Error("Unexpected artifact type");
  if(job.op==="video_proxy") { verifyVideoMetadata(job,bytes,result.metadata); }
  else if(job.op==="mesh_box") {
    if(result.metadata?.triangles!==12||result.metadata?.vertices!==8)throw Error("Mesh topology invalid");
    if(job.format==="stl"&&(bytes.length!==684||bytes.readUInt32LE(80)!==12))throw Error("STL topology invalid");
    if(job.format==="obj"&&(bytes.toString("utf8").match(/^f /gm)?.length!==12||bytes.toString("utf8").match(/^v /gm)?.length!==8))throw Error("OBJ topology invalid");
  } else {
    const ratio=job.op==="image_resize"?Math.min(1,job.width!/32,job.height!/16):1;
    const expectedWidth=job.op==="image_lab"?job.width:32*ratio, expectedHeight=job.op==="image_lab"?job.height:16*ratio;
    if(job.op==="image_lab"&&(result.metadata?.recipe!=="image-lab/v1"||JSON.stringify(result.metadata.operations)!==JSON.stringify(job.operations.map(o=>o.id))))throw Error("Unexpected recipe");
    const w=result.metadata?.width,h=result.metadata?.height;
    if(!Number.isInteger(w)||!Number.isInteger(h)||Math.abs(w-expectedWidth)>(job.op==="image_lab"?0:1)||Math.abs(h-expectedHeight)>(job.op==="image_lab"?0:1)||w<1||h<1)throw Error("Image dimensions invalid");
    if(job.format==="png"&&(!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||bytes.length<24||bytes.readUInt32BE(16)!==w||bytes.readUInt32BE(20)!==h))throw Error("PNG invalid");
    if(job.format==="jpeg"&&(bytes[0]!==255||bytes[1]!==216||bytes.at(-2)!==255||bytes.at(-1)!==217))throw Error("JPEG invalid");
    if(job.format==="webp"&&(bytes.toString("ascii",0,4)!=="RIFF"||bytes.toString("ascii",8,12)!=="WEBP"))throw Error("WebP invalid");
  }
  return {bytes, sha256, mime, metadata:result.metadata, seconds:result.seconds as number};
}

export class SnarkComputeExecutor implements ExecutorAdapter {
  readonly id=SNARKCOMPUTE_ID;
  readonly label="SnarkCompute · бесплатный облачный CPU";
  readonly profile:ExecutorProfile={kinds:["agent_tool"],editsFiles:true,shell:false,maxContextTokens:8192,quality:"normal",pause:"none",costTier:"free",order:1,explicitOnly:true,requiresWorkspace:true,permissionBase:["codex_cli","claude_code"]};
  constructor(private readonly deps:{status?:typeof snarkcomputeStatus;fetcher?:typeof fetch;credential?:()=>string|undefined}={}){}
  async probe():Promise<ExecutorProbe>{
    const s=await (this.deps.status??snarkcomputeStatus)();
    const ready=s.runtimeReady&&s.freeTierConfirmed&&s.protectedConfirmed&&s.jobKeyConfigured;
    return {installed:s.running,authenticated:ready,source:"ModelScope Protected v3 control plane and runtime",checkedAt:new Date().toISOString(),detail:ready?"Free 2 CPU / 16 GiB; explicit deterministic operations only":s.reason,model:"snarkcompute-v3"};
  }
  resourceRequest():ReturnType<ExecutorAdapter["resourceRequest"]>{return {class:"light",cpuSlots:1,ramMiB:256,vramMiB:0};}
  async run(c:ExecutorRunContext):Promise<ExecutorOutcome>{
    let sent=false;
    try {
      const spec=c.task.spec;
      if(spec.executor!==this.id||spec.allowedExecutors?.length!==1||spec.allowedExecutors[0]!==this.id||spec.permissions?.network!==true||spec.permissions?.fileWrite!==true||!c.workdir||spec.inputs?.length!==1)throw Error("Explicit executor, workspace, network and file-write approval required");
      if((c.task.attempts?.length??0)>1||c.task.executorState?.[this.id])throw Error("A previous attempt exists; reconcile instead of replaying");
      const job=parseComputeJob(spec.inputs[0]);
      const key=(this.deps.credential??(()=>process.env.SNARKCOMPUTE_JOB_KEY))();
      if(!/^[a-f0-9]{64}$/i.test(key||""))throw Error("Job credential not configured");
      const s=await (this.deps.status??snarkcomputeStatus)();
      if(!s.runtimeReady||!s.freeTierConfirmed||!s.protectedConfirmed)throw Error("Protected free runtime not verified");
      const approvedImage=job.op==="image_lab"?await loadApprovedImageLabInput(c.workdir,job,c.task.agentId):job.op==="video_proxy"?await loadApprovedVideo(c.workdir,job,c.task.agentId):undefined;
      if(job.op==="video_proxy"&&!s.videoProxyReady)throw Error("Video proxy recipe is not advertised by the cloud node");
      if(job.op==="image_lab"&&!s.imageLabReady)throw Error("Image Lab recipe is not advertised by the cloud node");
      if(job.op==="video_proxy"&&approvedImage!.length>(s.videoTransferMaxBytes??INLINE_LIMIT))throw Error("Cloud transfer capacity not confirmed");
      const filename="snarkcompute-result."+job.format;
      const receiptFile="snarkcompute-receipt.json";
      for(const name of [filename,receiptFile]) {
        try{await readFile(join(c.workdir,name));throw Error("Output already exists; not overwritten");}
        catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
      }
      if(c.signal.aborted)throw Error("Cancelled before dispatch");
      if(!c.checkpoint)throw Error("Durable queue checkpoint required");
      await c.checkpoint({phase:"dispatching",op:job.op,filename,at:new Date().toISOString()});
      let verified:ReturnType<typeof verifyComputeResult>;
      let cleanup:(()=>Promise<void>)|undefined;
      if(job.op==="video_proxy"&&approvedImage!.length>INLINE_LIMIT){
        sent=true;
        const transfer=await transferVideo(job,approvedImage!,c.task.id,key!,AbortSignal.any([c.signal,AbortSignal.timeout(Math.min(c.timeoutMs,165000))]),this.deps.fetcher??fetch,c.checkpoint);
        verified=verifyComputeResult(job,transfer.result);
        cleanup=transfer.cleanup;
      }else{
      const payload=job.op==="mesh_box"?job:job.op==="video_proxy"?{op:job.op,data:approvedImage!.toString("base64"),profile:job.profile}:job.op==="image_lab"?{op:job.op,data:approvedImage!.toString("base64"),operations:job.operations}:{op:job.op,format:job.format,data:syntheticPng().toString("base64"),...(job.op==="image_resize"?{width:job.width,height:job.height}:{})};
      sent=true;
      const response=await (this.deps.fetcher??fetch)(RUNTIME,{method:"POST",headers:{"Content-Type":"application/json","X-SnarkCompute-Key":key!},body:JSON.stringify(payload),redirect:"error",signal:AbortSignal.any([c.signal,AbortSignal.timeout(Math.min(c.timeoutMs,45000))])});
      if(!response.ok)throw Error("Remote job HTTP "+response.status);
      const reader=response.body?.getReader();if(!reader)throw Error("No response body");
      const parts:Uint8Array[]=[];let size=0;
      try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>Math.ceil(MAX/3)*4+8192){await reader.cancel();throw Error("Response too large");}parts.push(value);}}finally{reader.releaseLock();}
      verified=verifyComputeResult(job,JSON.parse(Buffer.concat(parts).toString("utf8")));
      }
      const {bytes,...meta}=verified;
      const receipt={service:this.id,version:3,taskId:c.task.id,operation:job.op,filename,bytes:bytes.length,...meta,...((job.op==="image_lab"||job.op==="video_proxy")?{inputSha256:job.inputSha256}:{}),cost:{tier:"free",providerCost:0},source:"ModelScope Snarks/SnarkCompute",verifiedAt:new Date().toISOString()};
      await writeFile(join(c.workdir,filename),bytes,{flag:"wx"});
      await writeFile(join(c.workdir,receiptFile),JSON.stringify(receipt,null,2)+"\n",{flag:"wx"});
      await c.checkpoint({phase:"result_saved",filename,sha256:meta.sha256});
      if(cleanup)await cleanup().catch(()=>undefined); // bounded TTL removes abandoned transfer
      return {ok:true,message:"Cloud artifact saved and verified",summary:JSON.stringify(receipt),provider:"modelscope",model:"snarkcompute-v3",providerCostUsd:0};
    } catch(e) {
      const message=e instanceof Error?e.message:"Cloud job failed";
      // Never retry an uncertain send automatically; the persisted checkpoint survives restart.
      return {ok:false,failureClass:sent?"network":"process",message:message.slice(0,250),...(sent?{}:{externalEffects:"none" as const})};
    }
  }
}

/** Same portable recipe, local placement. AgentOps owns the light CPU lease and checks. */
export class PortableCpuLocalExecutor implements ExecutorAdapter {
 readonly id="portable_cpu_local";
 readonly label="Переносимые рецепты · локальный CPU";
 readonly profile:ExecutorProfile={kinds:["agent_tool"],editsFiles:true,shell:false,maxContextTokens:8192,quality:"normal",pause:"none",costTier:"local",order:1,explicitOnly:true,requiresWorkspace:true,permissionBase:["codex_cli","claude_code"]};
 constructor(private readonly execute=runLocalVideoProxy){}
 async probe():Promise<ExecutorProbe>{
  let ready=false;
  try{ready=(await this.execute(["--probe"],Buffer.alloc(0),AbortSignal.timeout(4000))).available===true;}catch{}
  return {installed:ready,authenticated:ready,source:"Local FFmpeg portable recipe",checkedAt:new Date().toISOString(),detail:ready?"FFmpeg / FFprobe available":"Local video recipe unavailable",model:"video-proxy/v1"};
 }
 resourceRequest():ReturnType<ExecutorAdapter["resourceRequest"]>{return {class:"light",cpuSlots:2,ramMiB:512,vramMiB:0};}
 async run(c:ExecutorRunContext):Promise<ExecutorOutcome>{
  try{
   const spec=c.task.spec;
   if(spec.executor!==this.id||spec.allowedExecutors?.length!==1||spec.allowedExecutors[0]!==this.id||spec.permissions?.network!==false||spec.permissions?.fileWrite!==true||!c.workdir||spec.inputs?.length!==1)throw Error("Explicit local recipe and workspace required");
   if((c.task.attempts?.length??0)>1||c.task.executorState?.[this.id])throw Error("Previous attempt requires reconciliation");
   const job=parseComputeJob(spec.inputs[0]);
   if(job.op!=="video_proxy")throw Error("Unsupported local recipe");
   const bytes=await loadApprovedVideo(c.workdir,job,c.task.agentId);
   const filename="snarkcompute-result.mp4",receiptFile="snarkcompute-receipt.json";
   for(const name of [filename,receiptFile]){
    try{await readFile(join(c.workdir,name));throw Error("Output already exists");}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
   }
   if(c.signal.aborted||!c.checkpoint)throw Error("Cancelled or missing durable checkpoint");
   await c.checkpoint({phase:"dispatching",op:job.op,filename,at:new Date().toISOString()});
   const raw=await this.execute([job.profile],bytes,c.signal);
   if(c.signal.aborted)throw Error("Cancelled");
   const {bytes:out,...meta}=verifyComputeResult(job,raw);
   const receipt={service:this.id,version:3,taskId:c.task.id,operation:job.op,filename,bytes:out.length,...meta,inputSha256:job.inputSha256,cost:{tier:"local",providerCost:0},source:"local FFmpeg",verifiedAt:new Date().toISOString()};
   await writeFile(join(c.workdir,filename),out,{flag:"wx"});
   await writeFile(join(c.workdir,receiptFile),JSON.stringify(receipt,null,2)+"\n",{flag:"wx"});
   await c.checkpoint({phase:"result_saved",filename,sha256:meta.sha256});
   return {ok:true,message:"Local proxy saved and verified",summary:JSON.stringify(receipt),provider:"local",model:"video-proxy/v1",providerCostUsd:0};
  }catch(e){return {ok:false,failureClass:"process",message:(e instanceof Error?e.message:"Local recipe failed").slice(0,250),externalEffects:"none"};}
 }
}
