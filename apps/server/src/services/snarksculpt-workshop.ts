import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, realpath, readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { join, resolve, basename } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { brushInputSchema,fitInputSchema,decodeSculptMask } from "./snarksculpt-schema";
import { currentOpsContext } from "../agent-ops/context";

const home = "Y:/Приложения/SnarkSculpt";
const workspace = join(home,"workspace");
const blender = "C:/Program Files/Blender Foundation/Blender 5.2/blender.exe";
const runFile = promisify(execFile);
export const sculptModes = ["brush_smoke","fit_smoke","plan","fit"] as const;
export type SculptMode = typeof sculptModes[number];
export const sculptArtifacts = ["before.blend","after.blend","model.stl","model.glb","report.json","front.png","back.png","left.png","right.png","before-front.png","before-back.png","before-left.png","before-right.png","after-front.png","after-back.png","after-left.png","after-right.png","target-front.png","target-back.png","target-left.png","target-right.png"] as const;
type Artifact = typeof sculptArtifacts[number];
let busy=false;
export function snarksculptStatus(){return {installed: [blender,join(home,"prototype.py"),join(home,"silhouette_fit.py")].every(existsSync),busy,workspace,version:"0.2",backend:"geometric_fallback",visionLlm:false,maskSize:128,modes:sculptModes};}
export function validateSculptJob(job:string){if(typeof job!=="string"||!/^[a-zA-Z0-9_-]{1,64}$/.test(job))throw new Error("Invalid job name");return job;}
export function validateSculptRevision(revision:string){if(typeof revision!=="string"||! /^(rev|fit)-[0-9]{4,8}$/.test(revision))throw new Error("Invalid revision");return revision;}
async function checked(path:string,dir:boolean){
 const stat=await lstat(path);
 if((dir?!stat.isDirectory():!stat.isFile())||resolve(await realpath(path)).toLowerCase()!==resolve(path).toLowerCase())throw new Error("Invalid or redirected workspace path");
 return stat;
}
export async function snarksculptArtifact(job:string,revision:string,file:Artifact){
 validateSculptJob(job);validateSculptRevision(revision);
 if(!sculptArtifacts.includes(file))throw new Error("Unsupported artifact");
 await checked(workspace,true);await checked(join(workspace,job),true);
 const dir=join(workspace,job,revision);await checked(dir,true);
 const path=join(dir,file);const stat=await checked(path,false);
 if(stat.size>128*1024*1024)throw new Error("Artifact exceeds 128 MiB");
 return readFile(path);
}
export async function snarksculptRun(mode:SculptMode,requestedJob?:string){
 if(!sculptModes.includes(mode))throw new Error("Unsupported operation");
 if(!snarksculptStatus().installed)throw new Error("SnarkSculpt is not installed");
 const smoke=mode.endsWith("_smoke");
 const job=smoke?"smoke-"+randomUUID():validateSculptJob(requestedJob??"");
 if(busy)throw new Error("SnarkSculpt busy");
 busy=true;
 let release:(()=>void)|undefined;
 try{
  await checked(workspace,true);
  if(!smoke)await checked(join(workspace,job),true);
  const {agentOpsInstance}=await import("../agent-ops");
  const ops=await agentOpsInstance();
  if(!ops)throw new Error("Resource dispatcher unavailable; refusing CPU work");
  const context=currentOpsContext();
  const decision=await ops.dispatcher.acquire({holder:"snarksculpt:"+randomUUID(),agentId:context.agentId,origin:context.origin,purpose:"SnarkSculpt CPU",class:"light",cpuSlots:2,ramMiB:1024,vramMiB:0,ttlMs:180000});
  if(!decision.granted)throw new Error(decision.reason);
  release=()=>{ops.dispatcher.release(decision.lease.id);};
  const isFit=mode==="fit"||mode==="fit_smoke";
  const dir=join(workspace,job);
  const old=smoke?[]:await readdir(dir);
  const {stdout}=await runFile(blender,["--background","--factory-startup","--disable-autoexec","--threads","2","--python-exit-code","1","--python",join(home,isFit?"silhouette_fit.py":"prototype.py"),"--",job,smoke?"smoke":mode],{cwd:home,encoding:"utf8",timeout:120000,maxBuffer:1024*1024,windowsHide:true});
  const prefix=isFit?"SNARKSCULPT_FIT=":"SNARKSCULPT_RESULT=";
  const result=stdout.split(/\r?\n/).filter(line=>line.startsWith(prefix)).at(-1);
  if(!result)throw new Error("Missing Blender result sentinel");
  const reports=(await readdir(dir)).filter(n=>!old.includes(n)&&/^(rev|fit)-[0-9]{4,8}$/.test(n));
  if(reports.length!==1)throw new Error("Expected exactly one new revision");
  const revision=validateSculptRevision(basename(reports[0]));
  const report=JSON.parse((await snarksculptArtifact(job,revision,"report.json")).toString("utf8"));
  for(const f of ["before.blend","after.blend","model.stl","model.glb"] as const){await checked(join(dir,revision,f),false);}
  const views=isFit?Object.keys(report.history?.[0]?.views??{}):["front","right","back","left"];
  const previews:Record<string,string>={};
  for(const v of views){if(!["front","right","back","left"].includes(v))throw new Error("Invalid report view");const f=(isFit?"after-"+v+".png":v+".png") as Artifact;previews[v]=(await snarksculptArtifact(job,revision,f)).toString("base64");}
  if(!Object.keys(previews).length)throw new Error("No previews");
  return {job,revision,mode,report,previews};
 }finally{release?.();busy=false;}
}

/** Stage validated data into a unique job. No free-form filesystem paths or scripts. */
export async function snarksculptPrepare(mode:"plan"|"fit",input:unknown){
 const parsed=mode==="plan"?brushInputSchema.parse(input):fitInputSchema.parse(input);
 await checked(workspace,true);
 const job="sculpt-"+randomUUID(),dir=join(workspace,job);
 const source=parsed.source?await snarksculptArtifact(parsed.source.job,parsed.source.revision,"after.blend"):undefined;
 if(source&&source.length>100*1024*1024)throw Error("Source BLEND exceeds 100 MiB");
 const masks=mode==="fit"?Object.entries(fitInputSchema.parse(input).masks).filter((x):x is [string,string]=>typeof x[1]==="string").map(([name,data])=>[name,decodeSculptMask(data)] as const):[];
 await mkdir(dir);
 if(source)await writeFile(join(dir,"source.blend"),source,{flag:"wx"});
 const sourceField=source?{input:"source.blend"}:{};
 if(mode==="plan"){
  const data=brushInputSchema.parse(input);
  await writeFile(join(dir,"plan.json"),JSON.stringify({strokes:data.strokes,...sourceField}),{flag:"wx"});
 }else{
  const data=fitInputSchema.parse(input);
  for(const [name,mask] of masks)await writeFile(join(dir,name+"-mask.png"),mask,{flag:"wx"});
  await writeFile(join(dir,"fit.json"),JSON.stringify({center:data.center,span:data.span,iterations:data.iterations,views:masks.map(([name])=>name),...sourceField}),{flag:"wx"});
 }
 return {job,mode};
}
