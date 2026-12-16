// Managed Qwen4 smoke test; durable observations survive an interrupted MCP reply.
import { appendFileSync, mkdirSync } from "node:fs";
import { freemem } from "node:os";
import { dirname, join } from "node:path";
const base="http://127.0.0.1:4317", model="qwen4-35b-a3b-iq2-xxs";
const file=join(process.cwd(),"apps","server","data","qwen4-smoke-results.jsonl");
mkdirSync(dirname(file),{recursive:true});
const id="qwen4-stream-smoke-"+Date.now(), started=Date.now();
let minFree=Infinity;
function note(event,details={}){
  const line=JSON.stringify({id,at:new Date().toISOString(),seconds:(Date.now()-started)/1000,event,...details});
  appendFileSync(file,line+"\n");console.log(line);
}
async function get(path){const r=await fetch(base+path,{signal:AbortSignal.timeout(20000)});if(!r.ok)throw Error(path+" HTTP "+r.status);return r.json();}
try{
  const status=await get("/api/agent-ops/status");
  const a=await get("/api/system/local-runtimes/qwen4/admission?intent=start");
  const ram=status.resources?.memory?.freeMiB, gpu=status.resources?.gpu?.freeMiB;
  const reserve=status.mode?.limits;
  note("admission",{mode:status.mode?.mode,ramMiB:ram,vramMiB:gpu,decision:a.decision,leases:status.leases?.length});
  if(process.argv.includes("--admission-only")){note("admission-only");}
  else if(a.decision?.allowed!==true||a.decision?.requiresConfirmation||!Number.isFinite(ram)||!Number.isFinite(gpu)||!Number.isFinite(reserve?.reserveRamMiB)||!Number.isFinite(reserve?.reserveVramMiB)||ram<4096+Math.max(4096,reserve.reserveRamMiB)||gpu<12288+Math.max(0,reserve.reserveVramMiB)){
    note("not-started",{reason:"Admission or required measured memory including configured reserves unavailable"});process.exitCode=2;
  }else{
    const route={routeVersion:"0.1",route:{id,title:"Qwen4 streaming managed smoke test",author:{name:"SnarkRoute"}},nodes:[{id:"generate",type:"ai.text",params:{model,providerModelId:model,provider:"local_openai",executionProvider:"local_openai",prompt:"Вычисли 19 умножить на 21. Верни только целое число.",routingPolicy:{allowPaid:false}}}],edges:[]};
    let last=0;
    const sample=()=>{const free=freemem()/1048576;minFree=Math.min(minFree,free);if(Date.now()-last>=2000){last=Date.now();note("sample",{freeRamMiB:Math.floor(free),minFreeRamMiB:Math.floor(minFree)});}};
    sample();const timer=setInterval(sample,250);
    try{
      const r=await fetch(base+"/api/routes/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({route}),signal:AbortSignal.timeout(480000)});
      const j=await r.json(),n=j.nodeResults?.generate,o=n?.output;
      const result={http:r.status,status:j.status,runId:j.runId,text:o?.text,model:o?.model,provider:o?.provider,actualCredits:j.costSummary?.totalActualCredits,error:n?.error??j.error,minFreeRamMiB:Math.floor(minFree)};
      const verified=r.ok&&String(o?.text??"").trim()==="399"&&o?.provider==="local_openai"&&o?.model===model&&result.actualCredits===0;
      note("generation",{...result,verified});if(!verified)process.exitCode=3;
    }finally{clearInterval(timer);}
    const after=await get("/api/system/local-runtimes");note("after",{qwen:after.runtimes?.find(r=>r.id==="qwen4")});
  }
}catch(e){note("error",{error:String(e)});process.exitCode=1;}
