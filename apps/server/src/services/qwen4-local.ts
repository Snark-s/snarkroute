import { existsSync, statSync, readFileSync, mkdirSync, openSync, closeSync, appendFile } from "node:fs";
import { join, dirname } from "node:path";
import { freemem } from "node:os";
import { createHash } from "node:crypto";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { localServiceHome, localServiceUrl } from "./local-service-endpoints";
import { repoRoot } from "../server-paths";

export const QWEN4_MODEL_ID = "qwen4-35b-a3b-iq2-xxs";
export const QWEN4_QUANTIZATION = "UD-IQ2_XXS";
export const QWEN4_RUNTIME_ID = "qwen4";
export const QWEN4_IDLE_UNLOAD_MS = 600_000;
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
    const manifest = JSON.parse(readFileSync(join(c.home,"model-registry-iq2-xxs.json"),"utf8"));
    const expected = [
      ["Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf",11876524128,"514843cfeff9b3d621db01b91ede4607b8796b2a3ad84a22120914bbc1cfa295"],
      ["Qwen4-35B-A3B-UD-IQ2_XXS-00002-of-00002.gguf",11520258240,"419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4"],
      ["mmproj-BF16.gguf",902822144,"db3ccef727493272bd338ca87a3e186caaf5fe442118de1c561f7e07ac15a70e"]
    ] as const;
    return existsSync(c.executable) && manifest.model === QWEN4_MODEL_ID && manifest.quantization === QWEN4_QUANTIZATION && manifest.revision === "85a51187d937d87d799be9a10fa30732ee31432c" && Boolean(manifest.verifiedAt)
      && expected.every(([name,bytes,sha256])=>manifest.files.some((f:{name:string;bytes:number;sha256:string})=>f.name===name&&f.bytes===bytes&&f.sha256===sha256)&&statSync(join(c.home,name)).size===bytes);
  } catch { return false; }
}
/** Only the benchmarked local text installation is eligible for on-demand starts. */
export function qwen4InferenceVerified(): boolean {
  if (!qwen4Installed()) return false;
  try { return JSON.parse(readFileSync(join(qwen4Config().home,"model-registry-iq2-xxs.json"),"utf8")).inferenceVerified === true; }
  catch { return false; }
}

/** Experimental streaming profile: normal tensor loads use bounded reads rather than a global mmap.
 * Lazy PLE is mapped independently by the loader (upstream llama.cpp #27837).
 * Actual startup is still protected by the physical RAM watchdog. Old profiles remain available. */
export function qwen4MemoryProfile(env: NodeJS.ProcessEnv = process.env) {
  const name = env.QWEN4_MEMORY_PROFILE?.trim() || "stream-gpu";
  if(name === "conservative") return {name,ramMiB:12288,vramMiB:12288} as const;
  if(name !== "mapped-gpu" && name !== "stream-gpu") throw new Error("Unknown QWEN4_MEMORY_PROFILE");
  return {name,ramMiB:4096,vramMiB:12288} as const;
}
export function qwen4MinimumFreeRamMiB(reserveMiB:number,env: NodeJS.ProcessEnv = process.env) {
  return Math.max(4096,reserveMiB)+qwen4MemoryProfile(env).ramMiB;
}
/** Text only. Vision is unverified; native tool round trip was simulated. */
export function qwen4Args(port: string,env: NodeJS.ProcessEnv = process.env) {
  const profile=qwen4MemoryProfile(env);
  return ["--host","127.0.0.1","--port",port,"--alias",QWEN4_MODEL_ID,
    "-m","Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf","--load-mode",profile.name==="stream-gpu"?"none":"mmap","--lazy-mode","on",
    ...(profile.name==="conservative"?["--fit","on","--fit-target","2048"]:["--fit","off","--gpu-layers","all","--override-tensor","per_layer_token_embd=CPU","--batch-size","512","--ubatch-size","128",...(profile.name==="stream-gpu"?["--cache-ram","0"]:[]),"-lv","4"]),
    "-c",profile.name==="stream-gpu"?"8192":"4096","--parallel","1","--no-mmproj","--jinja","--no-warmup"];
}
/** Hash all memory-affecting launch arguments and budget, plus the verified runtime build. */
export function qwen4ResourceProfileRevision(env: NodeJS.ProcessEnv = process.env) {
  return createHash("sha256").update(JSON.stringify(["llama.cpp-b13004-cuda12.4",qwen4MemoryProfile(env), ...qwen4Args("8095",env)])).digest("hex").slice(0,16);
}
let child: ChildProcess | undefined;
let active = 0;
let idle: NodeJS.Timeout | undefined;
let lastError: string | undefined;
let ramWatch: NodeJS.Timeout | undefined;
let modeWatch: NodeJS.Timeout | undefined;
const MiB=1048576;
export function qwen4RamReserveBreached(freeMiB:number,reserveMiB:number) { return !Number.isFinite(freeMiB) || freeMiB < Math.max(4096,reserveMiB)+256; }
function clearRamWatch(){ if(ramWatch)clearInterval(ramWatch); if(modeWatch)clearInterval(modeWatch); ramWatch=undefined;modeWatch=undefined; }
/** Durable, best-effort startup measurements; logging cannot disable or delay the guard. */
function watchRam(p:ChildProcess, initialReserve:number, readReserve:()=>Promise<number>, logPath:string){
  clearRamWatch();let reserve=initialReserve;
  const started=Date.now();let minFree=freemem()/MiB, lastSample=started;
  const record=(event:string,detail?:string)=>{
    const free=freemem()/MiB;minFree=Math.min(minFree,free);
    appendFile(logPath,JSON.stringify({source:"qwen4-ram-guard",at:new Date().toISOString(),pid:p.pid,event,seconds:(Date.now()-started)/1000,freeRamMiB:Math.floor(free),minFreeRamMiB:Math.floor(minFree),reserveMiB:Math.max(4096,reserve),detail})+"\n",()=>{});
  };
  record("spawn");
  p.once("exit",(code,signal)=>record("exit",JSON.stringify({code,signal})));
  p.once("error",e=>record("process-error",e.message));
  ramWatch=setInterval(()=>{
    if(child!==p||!owned()){clearRamWatch();return;}
    const free=freemem()/MiB;minFree=Math.min(minFree,free);
    if(qwen4RamReserveBreached(free,reserve)){
      lastError=`Qwen4 stopped: free RAM ${Math.floor(free)} MiB approaches owner reserve ${Math.max(4096,reserve)} MiB`;
      p.kill();clearRamWatch();record("reserve-breached",lastError);return;
    }
    if(Date.now()-lastSample>=2000){lastSample=Date.now();record("sample");}
  },200);ramWatch.unref();
  modeWatch=setInterval(()=>{void readReserve().then(value=>{if(child===p&&Number.isFinite(value))reserve=value;}).catch(()=>{if(child===p&&owned()){lastError="Qwen4 stopped: RAM reserve policy unavailable";p.kill();clearRamWatch();record("reserve-policy-error",lastError);}});},2000);modeWatch.unref();
}
function owned() { return Boolean(child && child.exitCode === null && !child.killed); }
function armIdle() {
  if (idle) clearTimeout(idle);
  if (!owned() || active) return;
  idle=setTimeout(()=>{ if (!active && owned()) child?.kill(); },QWEN4_IDLE_UNLOAD_MS);idle.unref();
}
export function markQwen4Job(delta: 1|-1) { active=Math.max(0,active+delta); if(idle)clearTimeout(idle); if(!active)armIdle(); }
export async function qwen4Health() {
  try { const r=await fetch(qwen4Config().endpoint+"/models",{signal:AbortSignal.timeout(1500),redirect:"error"});const j=await r.json() as {object?:string;data?:Array<{id:string;object:string}>};return r.ok&&j.object==="list"&&Array.isArray(j.data)&&j.data.length===1&&j.data[0].id===QWEN4_MODEL_ID&&j.data[0].object==="model"; }catch{return false;}
}
let residentSample: {pid:number; at:number; mib:number; ram:number} | undefined;
let residentProbe: Promise<number> | undefined;
/** Only credit dedicated GPU memory attributed by Windows to our own live child. */
async function qwen4ResidentVramMiB(): Promise<number> {
  const pid=child?.pid;
  if (!owned() || !pid) return 0;
  if(residentSample?.pid===pid && Date.now()-residentSample.at<5000) return residentSample.mib;
  if(residentProbe) return residentProbe;
  residentProbe=new Promise<number>(resolve=>{
    const command=`$n=(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction Stop | Where-Object {$_.Name -like 'pid_${pid}_*'} | Measure-Object DedicatedUsage -Sum).Sum; $p=Get-Process -Id ${pid} -ErrorAction Stop; Write-Output "$([long]$n),$($p.WorkingSet64)"`;
    execFile("powershell.exe",["-NoProfile","-NonInteractive","-Command",command],{windowsHide:true,timeout:4000,maxBuffer:4096},(error,stdout)=>{
      const [bytes,ramBytes]=stdout.trim().split(",").map(Number); const same=!error&&owned()&&child?.pid===pid;
      const mib=same&&Number.isFinite(bytes)&&bytes>0?Math.floor(bytes/MiB):0;
      const ram=same&&Number.isFinite(ramBytes)&&ramBytes>0?Math.floor(ramBytes/MiB):0;
      residentSample={pid,at:Date.now(),mib,ram}; resolve(mib);
    });
  }).finally(()=>{residentProbe=undefined;});
  return residentProbe;
}
export async function readQwen4Status() {
  const ready=owned()&&await qwen4Health();
  const vram=ready?await qwen4ResidentVramMiB():0;
  const verified=ready&&owned();const ram=verified&&residentSample?.pid===child?.pid?residentSample?.ram??0:0;
  return {online:verified,...(verified&&vram>0?{residentModelIds:[QWEN4_MODEL_ID],residentVramMiB:{[QWEN4_MODEL_ID]:vram},...(ram>0?{residentRamMiB:{[QWEN4_MODEL_ID]:ram}}:{})}:{}),state:verified?(active?"busy":"ready"):owned()?"loading":lastError?"error":"stopped",busy:active>0,resourceClaim:owned()?(active?"active":"resident"):"none",detail:lastError??(!qwen4Installed()?"Verified installation not found":!qwen4Enabled()?"Staged, enable after acceptance tests":undefined)} as const;
}
export async function startQwen4() {
  if(!qwen4Enabled()||!qwen4Installed())throw new Error("Qwen4 is not enabled or verified files are missing");
  if(owned())return;
  if(await qwen4Health())throw new Error("Qwen4 port already occupied by an unmanaged process");
  const { withLocalRuntimeLease, agentOpsInstance } = await import("../agent-ops");
  const readReserve=async()=>{const ops=await agentOpsInstance();if(!ops)throw new Error("AgentOps must be running for guarded Qwen4 RAM admission");return (await ops.mode()).limits.reserveRamMiB;};
  const reserve=await readReserve();
  await withLocalRuntimeLease(QWEN4_RUNTIME_ID,QWEN4_MODEL_ID,async()=>{
    if(owned())return;
    const minimum=qwen4MinimumFreeRamMiB(reserve);
    if(!Number.isFinite(reserve)||freemem()/MiB<minimum)throw new Error(`Qwen4 ${qwen4MemoryProfile().name} startup needs ${minimum/1024} GiB free RAM including the owner reserve`);
    if(qwen4RamReserveBreached(freemem()/MiB,reserve))throw new Error("Qwen4 RAM reserve unavailable");
    const c=qwen4Config();mkdirSync(dirname(c.logPath),{recursive:true});const fd=openSync(c.logPath,"a");
    lastError=undefined;
    try{const p=spawn(c.executable,qwen4Args(c.port),{cwd:c.home,windowsHide:true,stdio:["ignore",fd,fd]});child=p;watchRam(p,reserve,readReserve,c.logPath);
      p.once("error",e=>{lastError=e.message;if(child===p){child=undefined;clearRamWatch();}});
      p.once("exit",code=>{if(child===p){child=undefined;clearRamWatch();if(!lastError&&code!==0&&code!==null)lastError="llama-server exited "+code;}});
    }finally{closeSync(fd);}
    try {for(let i=0;i<150;i++){if(!owned())throw new Error(lastError??"Qwen4 exited");if(await qwen4Health()){armIdle();return;}await new Promise(r=>setTimeout(r,2000));}throw new Error("Qwen4 startup timeout");}
    catch(e){if(owned())child?.kill();throw e;}
  });
}
export async function stopQwen4() { if(active)throw new Error("Qwen4 has active jobs");if(owned())child?.kill();if(idle)clearTimeout(idle); }
