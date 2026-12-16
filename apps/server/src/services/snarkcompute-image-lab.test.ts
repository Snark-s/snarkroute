import {describe,it,expect,vi,afterEach} from "vitest";
import {mkdtemp,rm,writeFile,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import sharp from "sharp";
import {prepareCloudImageLab,parseCloudImageLab,loadApprovedImageLabInput,readCloudImageLabResult,chooseImageLabPlacement} from "./snarkcompute-image-lab";
import {SnarkComputeExecutor} from "../agent-ops/snarkcompute-executor";
import type {ExecutorRunContext} from "../agent-ops/executors";
import {runImageLab} from "./image-lab";
let dir:string|undefined;
afterEach(async()=>{vi.unstubAllEnvs();if(dir){await rm(dir,{recursive:true,force:true});dir=undefined;}});
async function fixture(){
 dir=await mkdtemp(join(tmpdir(),"cloud-image-lab-"));vi.stubEnv("AGENT_OPS_DATA_DIR",dir);
 const png=await sharp({create:{width:64,height:32,channels:3,background:{r:25,g:120,b:75}}}).png().toBuffer();
 return {dataBase64:"data:image/png;base64,"+png.toString("base64"),operations:[{id:"invert"},{id:"grayscale"}],allowCloudTransfer:true};
}
describe("Cloud Image Lab",()=>{
 it("chooses local for cheap work and cloud under actual pressure only with consent",()=>{
  const f={requested:"auto" as const,allowCloudTransfer:true,cloudReady:true,pixels:4194304,inputBytes:6010844,operations:[{id:"canny"}],localBusy:false,localFreeMiB:8192};
  expect(chooseImageLabPlacement(f).node).toBe("local");
  expect(chooseImageLabPlacement({...f,localBusy:true}).node).toBe("cloud");
  expect(chooseImageLabPlacement({...f,localFreeMiB:3000}).node).toBe("cloud");
  expect(chooseImageLabPlacement({...f,localBusy:true,allowCloudTransfer:false}).node).toBe("local");
  expect(chooseImageLabPlacement({...f,requested:"cloud",cloudReady:false}).node).toBe("unavailable");
 });
 it("rejects no consent and unsupported stages before creating a workspace",async()=>{
  const body=await fixture();
  await expect(prepareCloudImageLab({...body,allowCloudTransfer:false})).rejects.toThrow();
  await expect(prepareCloudImageLab({...body,operations:[{id:"shell"}]})).rejects.toThrow();
  await expect(prepareCloudImageLab({...body,operations:[{id:"canny",params:{low:200,high:20}}]})).rejects.toThrow();
 });
 it("bounds the approved input by owner identity, workspace and SHA256",async()=>{
  const body=await fixture();const {spec}=await prepareCloudImageLab(body);
  const job=parseCloudImageLab(JSON.parse(spec.inputs![0]));
  const data=await loadApprovedImageLabInput(spec.workspace!,job,"owner");
  expect(data.toString("base64")).toBe(body.dataBase64.split(",")[1]);
  await expect(loadApprovedImageLabInput(spec.workspace!,job,"mcp:agent")).rejects.toThrow();
  await expect(loadApprovedImageLabInput(dir!,job,"owner")).rejects.toThrow();
  await writeFile(join(spec.workspace!,"selected-image.bin"),Buffer.from("changed"));
  await expect(loadApprovedImageLabInput(spec.workspace!,job,"owner")).rejects.toThrow();
 });
 it("passes only the selected bytes and recipe to the cloud; saves independently verifiable output",async()=>{
  const body=await fixture();const {spec}=await prepareCloudImageLab(body);
  const job=parseCloudImageLab(JSON.parse(spec.inputs![0]));
  const result=await runImageLab(body);const data=result.dataBase64.split(",")[1];
  const sha256=createHash("sha256").update(Buffer.from(data,"base64")).digest("hex");
  const f=vi.fn(async (_url:unknown,opts?:RequestInit)=>{
   const payload=JSON.parse(String(opts?.body));
   expect(payload).toEqual({op:"image_lab",data:body.dataBase64.split(",")[1],operations:job.operations});
   return new Response(JSON.stringify({ok:true,op:"image_lab",mime:"image/png",data,sha256,seconds:0.1,metadata:{width:64,height:32,recipe:"image-lab/v1",operations:["invert","grayscale"]}}));
  });
  const a=new SnarkComputeExecutor({status:async()=>({runtimeReady:true,freeTierConfirmed:true,protectedConfirmed:true,imageLabReady:true} as any),fetcher:f as any,credential:()=>"a".repeat(64)});
  const c={task:{id:"test-owner",agentId:"owner",spec,attempts:[{}]},workdir:spec.workspace,signal:new AbortController().signal,timeoutMs:5000,checkpoint:vi.fn(async()=>{})} as unknown as ExecutorRunContext;
  expect(await a.run(c)).toMatchObject({ok:true,providerCostUsd:0});
  expect(await readCloudImageLabResult(spec.workspace!,job)).toMatchObject({dataBase64:result.dataBase64,provenance:{costUsd:0}});
  expect(f).toHaveBeenCalledTimes(1);
  const receipt=JSON.parse(await readFile(join(spec.workspace!,"snarkcompute-receipt.json"),"utf8"));
  expect(receipt.inputSha256).toBe(job.inputSha256);
  c.task.agentId="mcp:untrusted";
  expect((await a.run(c)).ok).toBe(false);
  expect(f).toHaveBeenCalledTimes(1);
 });
});
