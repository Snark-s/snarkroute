import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentOpsDataDirectory } from "../agent-ops/ledger-instance";
import { PORTABLE_RECIPES } from "./portable-compute";
import type { TaskSpec } from "../agent-ops/types";
const LIMIT=PORTABLE_RECIPES["video-proxy/v1"].inputLimit;
const OUTPUT_LIMIT=PORTABLE_RECIPES["video-proxy/v1"].outputLimit;
const PREFIX="snarkcompute-video-";
const runner=fileURLToPath(new URL("../../../../workers/snarkcompute/video_proxy.py",import.meta.url));
export const VIDEO_PROFILES={preview_360:[640,360],preview_720:[1280,720]} as const;
export type VideoProfile=keyof typeof VIDEO_PROFILES;
export type VideoProxyJob={op:"video_proxy";format:"mp4";profile:VideoProfile;inputSha256:string};
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const isProfile=(x:unknown):x is VideoProfile=>typeof x==="string"&&Object.hasOwn(VIDEO_PROFILES,x);
export function parseVideoProxy(x:any):VideoProxyJob{
 if(!x||x.op!=="video_proxy"||x.format!=="mp4"||!isProfile(x.profile)||!/^[a-f0-9]{64}$/.test(x.inputSha256??"")||Object.keys(x).some(k=>!["op","format","profile","inputSha256"].includes(k)))throw Error("Invalid video proxy descriptor");
 return x;
}
export function inspectVideoProxy(body:{dataBase64?:unknown;profile?:unknown}){
 if(!isProfile(body.profile)||typeof body.dataBase64!=="string"||body.dataBase64.length>Math.ceil(LIMIT/3)*4+100)throw Error("Выбери MP4 до 64 МиБ и профиль прокси.");
 const m=/^data:video\/mp4;base64,([A-Za-z0-9+/=]+)$/.exec(body.dataBase64);
 if(!m)throw Error("Поддерживается только MP4.");
 const bytes=Buffer.from(m[1],"base64");
 if(bytes.length<12||bytes.length>LIMIT||bytes.toString("base64")!==m[1]||bytes.toString("ascii",4,8)!=="ftyp")throw Error("Invalid MP4 bytes");
 const job:VideoProxyJob={op:"video_proxy",format:"mp4",profile:body.profile,inputSha256:sha(bytes)};
 return {bytes,job};
}
const root=()=>resolve(agentOpsDataDirectory(),"sandbox");
async function checkedDirectory(workdir:string){
 const r=await realpath(root()),d=await realpath(workdir);
 if(dirname(d)!==r||!new RegExp("^"+PREFIX+"[a-f0-9-]{36}$").test(basename(d)))throw Error("Invalid selected-video workspace");
 return d;
}
export async function loadApprovedVideo(workdir:string,job:VideoProxyJob,agentId:string){
 if(agentId!=="owner")throw Error("Only an authenticated owner submission may transfer a selected video");
 const dir=await checkedDirectory(workdir),file=join(dir,"selected-video.mp4");
 if(await realpath(file)!==file||(await stat(file)).size>LIMIT)throw Error("Invalid staged video");
 const bytes=await readFile(file);
 if(bytes.length>LIMIT||sha(bytes)!==job.inputSha256)throw Error("Selected video digest mismatch");
 return bytes;
}
export function verifyVideoMetadata(job:VideoProxyJob,bytes:Buffer,meta:any){
 const [w,h]=VIDEO_PROFILES[job.profile];
 if(bytes.length<12||bytes.toString("ascii",4,8)!=="ftyp"||meta?.recipe!=="video-proxy/v1"||meta.profile!==job.profile||meta.width!==w||meta.height!==h||meta.codec!=="h264"||meta.audio!==false||Math.abs(meta.fps-24)>0.01||!Number.isFinite(meta.fps)||!Number.isFinite(meta.duration)||!Number.isFinite(meta.sourceDuration)||meta.duration<=0||meta.duration>20.15||meta.sourceDuration<=0||meta.sourceDuration>20||Math.abs(meta.duration-meta.sourceDuration)>0.15)throw Error("Invalid proxy metadata");
}
export async function prepareVideoProxy(body:{dataBase64?:unknown;profile?:unknown;allowCloudTransfer?:unknown},node:"local"|"cloud"){
 if(node==="cloud"&&body.allowCloudTransfer!==true)throw Error("Не разрешена передача выбранного видео.");
 const {bytes,job}=inspectVideoProxy(body);
 const id=randomUUID(),workspace=join(root(),PREFIX+id);
 await mkdir(root(),{recursive:true});await mkdir(workspace);
 await writeFile(join(workspace,"selected-video.mp4"),bytes,{flag:"wx"});
 // Independent ffprobe of the actual artifact, not only the remote receipt.
 const verifier=`import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import assert from "node:assert/strict";
const job=${JSON.stringify(job)};
const dimensions=${JSON.stringify(VIDEO_PROFILES[job.profile])};
const j=JSON.parse(readFileSync("snarkcompute-receipt.json","utf8"));
const source=readFileSync("selected-video.mp4"),output=readFileSync("snarkcompute-result.mp4");
const hash=b=>createHash("sha256").update(b).digest("hex");
assert.equal(hash(source),job.inputSha256);assert.equal(j.inputSha256,job.inputSha256);
assert.equal(hash(output),j.sha256);assert.equal(output.length,j.bytes);
assert.equal(j.cost.providerCost,0);assert.equal(j.metadata.profile,job.profile);
function inspect(path){return JSON.parse(execFileSync("ffprobe",["-v","error","-protocol_whitelist","file","-f","mov","-enable_drefs","0","-use_absolute_path","0","-show_entries","stream=codec_type,codec_name,width,height,avg_frame_rate,duration:format=duration","-of","json",path],{timeout:5000,maxBuffer:65536,windowsHide:true}));}
const input=inspect("selected-video.mp4"),result=inspect("snarkcompute-result.mp4");
const video=result.streams.find(s=>s.codec_type==="video");
assert.equal(result.streams.length,1);assert.equal(video.codec_name,"h264");assert.equal(video.avg_frame_rate,"24/1");
assert.deepEqual([video.width,video.height],dimensions);
const a=Number(input.streams.find(s=>s.codec_type==="video").duration||input.format.duration),b=Number(video.duration||result.format.duration);
assert.ok(a>0&&a<=20&&Math.abs(a-b)<=0.15);
console.log("PASS independent ffprobe, duration, frame rate, dimensions, digests and zero cost");
`;
 await writeFile(join(workspace,"verify.mjs"),verifier,{flag:"wx"});
 const executor=node==="cloud"?"snarkcompute_cpu":"portable_cpu_local";
 const spec:TaskSpec={title:"Подготовка видеопрокси · "+node,goal:"Создать H.264 видеопрокси из выбранного владельцем MP4 и независимо проверить его, не изменяя исходник.",workspace,isolation:"shared",executor,allowedExecutors:[executor],requirements:{kind:"agent_tool",quality:"normal"},permissions:{fileWrite:true,shell:"tests",network:node==="cloud"},inputs:[JSON.stringify(job)],checks:[{type:"file_exists",path:"snarkcompute-result.mp4"},{type:"command",command:"node",args:["verify.mjs"],timeoutMs:15000}],criteria:[{id:"artifact",description:"Проверены вход, MP4, размеры, частота кадров, длительность и стоимость.",review:"machine",checkIndexes:[0,1]}],retry:{maxAttempts:1,sameFailureLimit:1},budget:{wallMinutes:10,activeMinutes:3,subscriptionRuns:0,providerCost:0},idempotencyKey:"video-proxy-"+id};
 return {spec};
}
export async function readVideoProxyResult(workdir:string,job:VideoProxyJob){
 const dir=await checkedDirectory(workdir),file=join(dir,"snarkcompute-result.mp4"),receiptPath=join(dir,"snarkcompute-receipt.json");
 if(await realpath(file)!==file||await realpath(receiptPath)!==receiptPath||(await stat(file)).size>OUTPUT_LIMIT||(await stat(receiptPath)).size>8192)throw Error("Invalid proxy output");
 const b=await readFile(file),j=JSON.parse(await readFile(receiptPath,"utf8"));
 if(b.length>OUTPUT_LIMIT||sha(b)!==j.sha256||j.inputSha256!==job.inputSha256||j.cost?.providerCost!==0)throw Error("Video artifact integrity failure");
 verifyVideoMetadata(job,b,j.metadata);
 return {dataBase64:"data:video/mp4;base64,"+b.toString("base64"),metadata:j.metadata,provenance:{provider:j.source,sha256:j.sha256,costUsd:0}};
}
export async function runLocalVideoProxy(args:string[],input:Buffer,signal:AbortSignal):Promise<any>{
 if(signal.aborted)throw Error("Cancelled");
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|LANG|LC_ALL|PATHEXT)$/i.test(k)));
 return new Promise((resolve,reject)=>{
  const p=spawn("python",[runner,...args],{windowsHide:true,env,stdio:["pipe","pipe","ignore"],signal:AbortSignal.any([signal,AbortSignal.timeout(35000)])});
  let size=0;const parts:Buffer[]=[];
  p.stdout.on("data",(b:Buffer)=>{size+=b.length;if(size>Math.ceil(OUTPUT_LIMIT/3)*4+8192){p.kill();reject(Error("Local recipe output too large"));}else parts.push(b);});
  p.on("error",()=>reject(Error("Local recipe unavailable or cancelled")));
  p.stdin.on("error",()=>{});
  p.on("close",code=>{if(code!==0){reject(Error("Local video recipe failed"));return;}try{resolve(JSON.parse(Buffer.concat(parts).toString("utf8")));}catch{reject(Error("Invalid local recipe result"));}});
  p.stdin.end(input);
 });
}
