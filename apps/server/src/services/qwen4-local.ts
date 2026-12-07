import { existsSync, statSync, readFileSync, mkdirSync, openSync, closeSync } from "node:fs";
import { join, dirname } from "node:path";
import { freemem } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { localServiceHome, localServiceUrl } from "./local-service-endpoints";
import { repoRoot } from "../server-paths";

export const QWEN4_MODEL_ID = "qwen4-35b-a3b-iq3-xxs";
export const QWEN4_RUNTIME_ID = "qwen4";
export function qwen4Enabled(env: NodeJS.ProcessEnv = process.env) { return env.QWEN4_LOCAL_ENABLED === "1"; }
export function qwen4Config() {
  const home = localServiceHome("qwen4_home");
  if (!home) throw new Error("Qwen4 home is not registered");
  const endpoint = localServiceUrl("qwen4_inference", "/v1");
  return {home, endpoint, port: new URL(endpoint).port, executable: join(home,"runtime-b13004","llama-server.exe"),
    logPath:join(repoRoot,"apps","server","data","qwen4-runtime.log")};
}
export function qwen4Installed() {
  try {
    const c = qwen4Config();
    const manifest = JSON.parse(readFileSync(join(c.home,"model-registry.json"),"utf8"));
    const expected = [
      ["Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf",17214963808],
      ["Qwen4-35B-A3B-UD-IQ3_XXS-00002-of-00002.gguf",11520258240],
      ["mmproj-BF16.gguf",902822144]
    ] as const;
    return existsSync(c.executable) && manifest.model === QWEN4_MODEL_ID && Boolean(manifest.verifiedAt)
      && expected.every(([name,bytes])=>manifest.files.some((f:{name:string;bytes:number;sha256:string})=>f.name===name&&f.bytes===bytes&&/^[a-f0-9]{64}$/.test(f.sha256))&&statSync(join(c.home,name)).size===bytes);
  } catch { return false; }
}
/** Conservative text-only launch. Vision and tool calls remain unverified. */
export function qwen4Args(port: string) {
  return ["--host","127.0.0.1","--port",port,"--alias",QWEN4_MODEL_ID,
    "-m","Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf","--load-mode","mmap","--lazy-mode","on",
    "--override-tensor","per_layer_token_embd=CPU","--fit","on","--fit-target","4096","-c","4096","--parallel","1","--no-mmproj","--jinja","--no-warmup"];
}
let child: ChildProcess | undefined;
let active = 0;
let idle: NodeJS.Timeout | undefined;
let lastError: string | undefined;
function owned() { return Boolean(child && child.exitCode === null && !child.killed); }
function armIdle() {
  if (idle) clearTimeout(idle);
  if (!owned() || active) return;
  idle=setTimeout(()=>{ if (!active && owned()) child?.kill(); },120_000);idle.unref();
}
export function markQwen4Job(delta: 1|-1) { active=Math.max(0,active+delta); if(idle)clearTimeout(idle); if(!active)armIdle(); }
export async function qwen4Health() {
  try { const r=await fetch(qwen4Config().endpoint+"/models",{signal:AbortSignal.timeout(1500),redirect:"error"});const j=await r.json() as {object?:string;data?:Array<{id:string;object:string}>};return r.ok&&j.object==="list"&&Array.isArray(j.data)&&j.data.length===1&&j.data[0].id===QWEN4_MODEL_ID&&j.data[0].object==="model"; }catch{return false;}
}
export async function readQwen4Status() {
  const ready=owned()&&await qwen4Health();
  return {online:ready,state:ready?(active?"busy":"ready"):owned()?"loading":lastError?"error":"stopped",busy:active>0,resourceClaim:owned()?(active?"active":"resident"):"none",detail:lastError??(!qwen4Installed()?"Verified installation not found":!qwen4Enabled()?"Staged, enable after acceptance tests":undefined)} as const;
}
export async function startQwen4() {
  if(!qwen4Enabled()||!qwen4Installed())throw new Error("Qwen4 is not enabled or verified files are missing");
  if(owned())return;
  if(await qwen4Health())throw new Error("Qwen4 port already occupied by an unmanaged process");
  if(freemem()<16*1024**3)throw new Error("Qwen4 startup requires at least 16 GiB free system RAM for initial validation");
  const { withLocalRuntimeLease } = await import("../agent-ops");
  await withLocalRuntimeLease(QWEN4_RUNTIME_ID,QWEN4_MODEL_ID,async()=>{
    if(owned())return;
    const c=qwen4Config();mkdirSync(dirname(c.logPath),{recursive:true});const fd=openSync(c.logPath,"a");
    lastError=undefined;
    try{const p=spawn(c.executable,qwen4Args(c.port),{cwd:c.home,windowsHide:true,stdio:["ignore",fd,fd]});child=p;
      p.once("error",e=>{lastError=e.message;if(child===p)child=undefined;});
      p.once("exit",code=>{if(child===p){child=undefined;if(code!==0&&code!==null)lastError="llama-server exited "+code;}});
    }finally{closeSync(fd);}
    try {for(let i=0;i<150;i++){if(!owned())throw new Error(lastError??"Qwen4 exited");if(await qwen4Health()){armIdle();return;}await new Promise(r=>setTimeout(r,2000));}throw new Error("Qwen4 startup timeout");}
    catch(e){if(owned())child?.kill();throw e;}
  });
}
export async function stopQwen4() { if(active)throw new Error("Qwen4 has active jobs");if(owned())child?.kill();if(idle)clearTimeout(idle); }
