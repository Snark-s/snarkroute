import { describe,it,expect,vi } from "vitest";
import { mkdtemp,readFile,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { SnarkComputeExecutor,parseComputeJob,syntheticPng,verifyComputeResult } from "./snarkcompute-executor";
import type { ExecutorRunContext } from "./executors";
const ready={runtimeReady:true,freeTierConfirmed:true,protectedConfirmed:true,jobKeyConfigured:true,running:true};
const data=syntheticPng();
const result={ok:true,op:"image_convert",mime:"image/png",data:data.toString("base64"),sha256:createHash("sha256").update(data).digest("hex"),metadata:{width:32,height:16},seconds:0.1};
const job=JSON.stringify({op:"image_convert",synthetic:true,format:"png"});
const context=(dir:string)=>({task:{id:"test-task",spec:{executor:"snarkcompute_cpu",allowedExecutors:["snarkcompute_cpu"],permissions:{network:true,fileWrite:true},inputs:[job]},attempts:[{}]},workdir:dir,signal:new AbortController().signal,timeoutMs:5000,checkpoint:vi.fn(async()=>{})}) as unknown as ExecutorRunContext;
function adapter(fetcher:typeof fetch,status=ready){return new SnarkComputeExecutor({fetcher,status:async()=>status as any,credential:()=>"a".repeat(64)});}
describe("SnarkCompute shared queue adapter",()=>{
 it("refuses unapproved file upload and unknown operations",()=>{
  expect(()=>parseComputeJob('{"op":"image_convert","format":"png","path":"private.png"}')).toThrow();
  expect(()=>parseComputeJob('{"op":"shell","command":"whoami"}')).toThrow();
 });
 it("creates a real synthetic PNG and independently validates the output",()=>{
  expect(verifyComputeResult(parseComputeJob(job),result).bytes).toEqual(data);
  expect(()=>verifyComputeResult(parseComputeJob(job),{...result,sha256:"0".repeat(64)})).toThrow();
  expect(()=>verifyComputeResult(parseComputeJob(job),{...result,metadata:{width:99,height:16}})).toThrow();
 });
 it("uses a light reservation and explicit-only routing",()=>{
  const a=adapter(vi.fn() as any);
  expect(a.profile).toMatchObject({explicitOnly:true,costTier:"free",kinds:["agent_tool"]});
  expect(a.resourceRequest()).toMatchObject({class:"light",vramMiB:0,cpuSlots:1});
 });
 it("saves verified artifact and receipt, and refuses duplicate dispatch",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"snarkcompute-test-"));
  try {
   const fetcher=vi.fn(async()=>new Response(JSON.stringify(result)));
   const a=adapter(fetcher as any);const c=context(dir);
   expect(await a.run(c)).toMatchObject({ok:true,providerCostUsd:0});
   expect(await readFile(join(dir,"snarkcompute-result.png"))).toEqual(data);
   expect(JSON.parse(await readFile(join(dir,"snarkcompute-receipt.json"),"utf8"))).toMatchObject({sha256:result.sha256,cost:{providerCost:0}});
   expect(c.checkpoint).toHaveBeenCalledTimes(2);
   expect((await a.run(c)).ok).toBe(false);expect(fetcher).toHaveBeenCalledTimes(1);
  }finally{await rm(dir,{recursive:true,force:true});}
 });
 it("refuses absent network approval and paid or public configuration",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"snarkcompute-test-"));
  try{
   const f=vi.fn();const c=context(dir);c.task.spec.permissions!.network=false;
   expect((await adapter(f as any).run(c)).ok).toBe(false);
   expect((await adapter(f as any,{...ready,freeTierConfirmed:false}).run(context(dir))).ok).toBe(false);
   expect(f).not.toHaveBeenCalled();
  }finally{await rm(dir,{recursive:true,force:true});}
 });
 it("records the intent before a lost response and refuses a persisted uncertain retry",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"snarkcompute-test-"));
  try{
   const f=vi.fn(async()=>{throw Error("network interrupted")});
   const a=adapter(f as any);const c=context(dir);
   expect(await a.run(c)).toMatchObject({ok:false,failureClass:"network"});
   expect(c.checkpoint).toHaveBeenCalledWith(expect.objectContaining({phase:"dispatching"}));
   c.task.executorState={snarkcompute_cpu:{phase:"dispatching"}};
   expect((await a.run(c)).ok).toBe(false);expect(f).toHaveBeenCalledTimes(1);
  }finally{await rm(dir,{recursive:true,force:true});}
 });
});
