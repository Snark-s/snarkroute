import Fastify from "fastify";
import sharp from "sharp";
import {describe,it,expect,vi,beforeEach,afterEach} from "vitest";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
const mocks=vi.hoisted(()=>({submit:vi.fn(),get:vi.fn(),status:vi.fn(),cloud:vi.fn()}));
vi.mock("../agent-ops",()=>({agentOpsInstance:()=>Promise.resolve({tasks:{submit:mocks.submit,get:mocks.get},status:mocks.status})}));
vi.mock("./agent-ops",()=>({resolveHttpIdentity:(_ops:unknown,req:any)=>req.headers["x-test-owner"]==="yes"?{kind:"owner",id:"owner"}:{kind:"mcp",id:"mcp:test"}}));
vi.mock("../services/snarkcompute-workshop",()=>({snarkcomputeStatus:mocks.cloud}));
import {registerImageLabRoutes} from "./image-lab";
let dir:string;
beforeEach(async()=>{vi.clearAllMocks();dir=await mkdtemp(join(tmpdir(),"cloud-image-route-"));vi.stubEnv("AGENT_OPS_DATA_DIR",dir);mocks.cloud.mockResolvedValue({imageLabReady:true});mocks.status.mockResolvedValue({resources:{memory:{freeMiB:8192}},mode:{mode:"free"},ownerActivity:{busy:false},leases:[]});mocks.submit.mockResolvedValue({task:{id:"t-test",state:"queued"}});});
afterEach(async()=>{vi.unstubAllEnvs();await rm(dir,{recursive:true,force:true});});
async function fixture(){const b=await sharp({create:{width:32,height:16,channels:3,background:{r:12,g:34,b:56}}}).png().toBuffer();return {dataBase64:"data:image/png;base64,"+b.toString("base64"),operations:[{id:"invert"}],placement:"cloud",allowCloudTransfer:true};}
describe("Image Lab owner dispatch",()=>{
 it("rejects an unauthenticated agent and missing consent, without queuing or contacting cloud",async()=>{
  const app=Fastify();registerImageLabRoutes(app);const body=await fixture();
  try{
   expect((await app.inject({method:"POST",url:"/api/image-lab/dispatch",payload:body})).statusCode).toBe(403);
   expect((await app.inject({method:"POST",url:"/api/image-lab/dispatch",headers:{"x-test-owner":"yes"},payload:{...body,allowCloudTransfer:false}})).statusCode).toBe(400);
   expect(mocks.submit).not.toHaveBeenCalled();expect(mocks.cloud).not.toHaveBeenCalled();
  }finally{await app.close();}
 });
 it("submits approved selected image through the existing queue, without storing base64 in task spec",async()=>{
  const app=Fastify();registerImageLabRoutes(app);const body=await fixture();
  try{
   const r=await app.inject({method:"POST",url:"/api/image-lab/dispatch",headers:{"x-test-owner":"yes"},payload:body});
   expect(r.statusCode,r.body).toBe(202);expect(r.json()).toMatchObject({node:"cloud",taskId:"t-test"});
   const [identity,spec]=mocks.submit.mock.calls[0];
   expect(identity.id).toBe("owner");expect(spec.executor).toBe("snarkcompute_cpu");expect(spec.budget.providerCost).toBe(0);
   expect(JSON.stringify(spec)).not.toContain(body.dataBase64.split(",")[1]);
  }finally{await app.close();}
 });
 it("chooses local for cheap auto jobs and refuses explicit cloud if unavailable",async()=>{
  const app=Fastify();registerImageLabRoutes(app);const body=await fixture();
  try{
   const a=await app.inject({method:"POST",url:"/api/image-lab/dispatch",headers:{"x-test-owner":"yes"},payload:{...body,placement:"auto"}});
   expect(a.statusCode,a.body).toBe(200);expect(a.json()).toMatchObject({node:"local"});
   mocks.cloud.mockResolvedValue({imageLabReady:false});
   const b=await app.inject({method:"POST",url:"/api/image-lab/dispatch",headers:{"x-test-owner":"yes"},payload:body});
   expect(b.statusCode).toBe(503);expect(mocks.submit).not.toHaveBeenCalled();
  }finally{await app.close();}
 });
});
