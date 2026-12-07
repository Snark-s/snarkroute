import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, realpath, readFile, writeFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { registerLocalCommandRuntime, registerLocalRuntimeController } from "./local-runtime-registry";
const run = promisify(execFile);
const home = "Y:/Приложения/Unlimited-SVG", workspace = join(home,"workspace");
const linuxHome = "/mnt/y/Приложения/Unlimited-SVG", python = "/home/serge/.local/share/unlimited-svg/venv/bin/python";
const revision = "b639846504cd82058351bd2db65da17c4a848b6c";
let busy=false;
const installed=()=>existsSync(join(home,"vectorize.py"))&&existsSync(join(home,"model","model-00001-of-000001.safetensors"))&&existsSync(join(home,"runtime-ready.json"));
registerLocalCommandRuntime({id:"unlimited_svg",label:"Unlimited-SVG",demand:"heavy",recommendedFreeVramMiB:10240,recommendedRamMiB:8192});
registerLocalRuntimeController("unlimited_svg",{status:async()=>({online:installed(),state:busy?"busy":installed()?"ready":"stopped",busy,resourceClaim:busy?"active":"none",detail:"WSL CUDA, one-shot CLI"})});
export function unlimitedSVGStatus(){return {installed:installed(),busy,verified:existsSync(join(home,"verified.json")),revision,workspace,device:"cuda",license:"MIT"};}
export type VectorizeInput={imageBase64:string;temperature?:number;maxTokens?:number};
export async function unlimitedSVGGenerate(input:VectorizeInput){
  const temperature=input.temperature??0,maxTokens=input.maxTokens??16384;
  if(typeof input.imageBase64!=="string"||input.imageBase64.length>14_000_000||!(/^[A-Za-z0-9+/]+={0,2}$/).test(input.imageBase64)||input.imageBase64.length%4!==0)throw Error("Invalid image base64 (max 10 MiB)");
  if(typeof temperature!=="number"||!Number.isFinite(temperature)||temperature<0||temperature>.8||!Number.isInteger(maxTokens)||maxTokens<128||maxTokens>30000)throw Error("Invalid generation parameters");
  const bytes=Buffer.from(input.imageBase64,"base64");
  if(bytes.length>10*1024*1024||bytes.length<12)throw Error("Invalid image size");
  if(!(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||bytes.subarray(0,3).equals(Buffer.from([255,216,255]))||bytes.toString("ascii",0,4)==="RIFF"&&bytes.toString("ascii",8,12)==="WEBP"))throw Error("Expected PNG, JPEG or WebP");
  if(busy)throw Error("Unlimited-SVG is busy");
  if(!installed())throw Error("Unlimited-SVG runtime not installed");
  busy=true;
  try{
    const {withLocalRuntimeLease}=await import("../agent-ops");
    return await withLocalRuntimeLease("unlimited_svg",undefined,async()=>{
      await mkdir(workspace,{recursive:true});const actual=await realpath(workspace);
      if(resolve(actual).toLowerCase()!==resolve(workspace).toLowerCase())throw Error("Redirected workspace refused");
      const id=randomUUID(), folder=join(actual,id);await mkdir(folder);
      const source=join(folder,"input.img"),output=join(folder,"output.svg"),linuxFolder=linuxHome+"/workspace/"+id;
      await writeFile(source,bytes,{flag:"wx"});
      await run("wsl.exe",["-d","Ubuntu-24.04","--exec","timeout","--kill-after=10s","900s",python,linuxHome+"/vectorize.py",linuxFolder+"/input.img",linuxFolder+"/output.svg","--temperature",String(temperature),"--max-tokens",String(maxTokens)],{timeout:930000,windowsHide:true,maxBuffer:4*1024*1024});
      if((await stat(output)).size>8*1024*1024)throw Error("SVG exceeds 8 MiB");
      const svg=await readFile(output,"utf8");
      return {id,svg,output,revision,cost:{provider:0,currency:"USD"}};
    });
  }finally{busy=false;}
}
