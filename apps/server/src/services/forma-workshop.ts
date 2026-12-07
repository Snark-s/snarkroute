import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
const home = "Y:/Приложения/Forma";
const runner = join(home,"runner.mjs");
const workspace = join(home,"workspace");
const formats = ["glb","stl","3mf","step","obj"] as const;
export type FormaFormat = typeof formats[number];
export function formaStatus(){return {installed:existsSync(runner)&&existsSync(join(home,"node_modules/forma-3d/wasm/forma.wasm")),version:"0.4.5",workspace,formats};}
let busy=false;
export async function formaGenerate(code:string,format:FormaFormat="glb"){
  if(typeof code!=="string"||!code.trim()||code.length>32000||!formats.includes(format))throw new Error("Invalid Forma script or format");
  if(!formaStatus().installed)throw new Error("Forma is not installed");
  if(busy)throw new Error("Forma is busy; retry later");
  busy=true;
  try {
    await mkdir(workspace,{recursive:true});
    if(!(await lstat(workspace)).isDirectory()||resolve(await realpath(workspace)).toLowerCase()!==resolve(workspace).toLowerCase())throw new Error("Redirected workspace refused");
    const id=randomUUID(),dir=join(workspace,id);
    await mkdir(dir);
    await writeFile(join(dir,"model.forma"),code,{flag:"wx"});
    const {stdout}=await promisify(execFile)(process.execPath,["--max-old-space-size=256",runner,dir,format],{cwd:home,timeout:30000,maxBuffer:1024*1024,windowsHide:true});
    const observation=JSON.parse(stdout);
    const preview=(await readFile(join(dir,"preview.png"))).toString("base64");
    return {id,format,path:join(dir,"model."+format),preview,observation};
  } finally {busy=false;}
}
export async function formaArtifact(id:string,format:FormaFormat){
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)||!formats.includes(format))throw new Error("Invalid artifact");
  const p=join(workspace,id,"model."+format);
  if(!(await lstat(p)).isFile()||resolve(await realpath(p)).toLowerCase()!==resolve(p).toLowerCase())throw new Error("Invalid artifact path");
  return readFile(p);
}
