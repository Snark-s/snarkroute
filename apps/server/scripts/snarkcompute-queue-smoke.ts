/** Live synthetic-only check of the actual shared queue and independent Acceptor.
 * Invoke from repo with root .env loaded; no owner data leaves the computer.
 * Reusing the same run ID reuses the same durable task.
 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SnarkComputeExecutor } from "../src/agent-ops/snarkcompute-executor";
import type { ExecutorRunContext } from "../src/agent-ops/executors";

const mode=process.argv[2]??"queue";
const runId=process.argv[3]??"protected-v3-20261212";
if(!/^[a-z0-9-]{1,60}$/.test(runId))throw Error("Invalid run ID");
const repo=join(import.meta.dirname,"..","..","..");
const dir=join(repo,"apps","server","data","agent-ops","sandbox","snarkcompute-"+mode+"-"+runId);
await mkdir(dir,{recursive:true});
const inputs=[JSON.stringify({op:"image_resize",synthetic:true,width:8,height:8,format:"png"})];
const spec={title:"SnarkCompute: synthetic image resize",goal:"Produce an 8x4 PNG from a generated 32x16 test image using only the free Protected ModelScope worker; save the artifact and receipt. No owner data, no paid fallback.",workspace:dir,isolation:"shared",executor:"snarkcompute_cpu",allowedExecutors:["snarkcompute_cpu"],requirements:{kind:"agent_tool",quality:"normal"},permissions:{fileWrite:true,shell:"tests",network:true},inputs,checks:[{type:"file_exists",path:"snarkcompute-result.png"},{type:"command",command:"node",args:["verify.mjs"],timeoutMs:10000}],criteria:[{id:"artifact",description:"The PNG exists and independent byte-level dimension and hash checks match the receipt",review:"machine",checkIndexes:[0,1]}],retry:{maxAttempts:1,sameFailureLimit:1},budget:{wallMinutes:5,activeMinutes:2,subscriptionRuns:0,providerCost:0},idempotencyKey:"snarkcompute-"+mode+"-"+runId};
const verifier=`import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
const b=readFileSync("snarkcompute-result.png");
const j=JSON.parse(readFileSync("snarkcompute-receipt.json","utf8"));
assert.equal(b.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
assert.equal(b.readUInt32BE(16),8);
assert.equal(b.readUInt32BE(20),4);
assert.equal(createHash("sha256").update(b).digest("hex"),j.sha256);
assert.equal(j.bytes,b.length);
assert.equal(j.operation,"image_resize");
assert.equal(j.cost.providerCost,0);
assert.equal(j.source,"ModelScope Snarks/SnarkCompute");
console.log("PASS independent image dimensions, digest, provenance and zero cost");
`;
try{await writeFile(join(dir,"verify.mjs"),verifier,{flag:"wx"});}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST"||await readFile(join(dir,"verify.mjs"),"utf8")!==verifier)throw e;}
if(mode==="direct"){
 const a=new SnarkComputeExecutor();
 const c={task:{id:runId,spec,attempts:[{}]},workdir:dir,signal:new AbortController().signal,timeoutMs:30000,checkpoint:async(state:Record<string,unknown>)=>writeFile(join(dir,"smoke-checkpoint.json"),JSON.stringify(state))} as unknown as ExecutorRunContext;
 const out=await a.run(c);
 if(!out.ok)throw Error(out.message);
 const r=JSON.parse(await readFile(join(dir,"snarkcompute-receipt.json"),"utf8"));
 const b=await readFile(join(dir,r.filename));
 if(b.readUInt32BE(16)!==8||b.readUInt32BE(20)!==4||createHash("sha256").update(b).digest("hex")!==r.sha256)throw Error("Independent check failed");
 console.log(JSON.stringify({mode,verified:true,artifact:join(dir,r.filename),receipt:r}));
}else if(mode==="queue"){
 const credential=process.env.SNARKROUTE_MCP_TOKEN;
 if(!credential)throw Error("MCP credential not configured");
 const client=new Client({name:"snarkcompute-smoke",version:"1"});
 await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"),{requestInit:{headers:{Authorization:"Bearer "+credential}}}));
 async function tool(name:string,args:Record<string,unknown>){
  const r=await client.callTool({name,arguments:args},undefined,{timeout:20000}) as {isError?:boolean,content:Array<{text?:string}>};
  const body=JSON.parse(r.content[0]?.text??"{}");
  if(r.isError)throw Error(String(body.error??body.message??"MCP tool refused"));
  return body;
 }
 try{
  const who=await tool("agent_whoami",{});
  if(!who.identity?.id)throw Error("Identity unverified");
  const detail=await tool("agent_capability_detail",{id:"executor:snarkcompute_cpu"});
  console.log(JSON.stringify({phase:"catalog",detail:detail.entry?.status??detail.status??null}));
  const task=await tool("agent_delegate_submit",spec);
  if(!task.taskId)throw Error("Queue did not return a task ID");
  console.log(JSON.stringify({phase:"submitted",taskId:task.taskId,state:task.state}));
  const duplicate=await tool("agent_delegate_submit",spec);
  if(duplicate.taskId!==task.taskId)throw Error("Idempotency failed");
  const deadline=Date.now()+45000;
  let last="";
  do{
   const s=await tool("agent_delegate_status",{taskId:task.taskId});
   if(s.state!==last){last=s.state;console.log(JSON.stringify({taskId:task.taskId,state:s.state,reason:s.reason}));}
   if(["verified","failed","blocked","cancelled","unknown_outcome"].includes(s.state))break;
   await new Promise(resolve=>setTimeout(resolve,2000));
  }while(Date.now()<deadline);
  if(last==="verified"){const r=JSON.parse(await readFile(join(dir,"snarkcompute-receipt.json"),"utf8"));console.log(JSON.stringify({mode,verified:true,taskId:task.taskId,artifact:join(dir,r.filename),receipt:r}));}
  else{console.log(JSON.stringify({mode,verified:false,taskId:task.taskId,state:last}));process.exitCode=2;}
 }finally{await client.close();}
}else throw Error("Use direct or queue");
