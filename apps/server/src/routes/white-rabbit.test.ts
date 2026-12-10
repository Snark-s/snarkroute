import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerWhiteRabbitRoutes } from "./white-rabbit";
import { formUrl, readRabbitForm, snapshotFrom } from "./white-rabbit-form";
import type { ReadResult } from "../services/snarkbrowser/service";
import type { AgentOps } from "../agent-ops";
import type { AgentIdentity } from "../agent-ops/types";
const id="1234567890abcdef";
const url="https://example.org/form";
const call={id,form_url:url,status:"new"};
const fixture={ok:true,finalUrl:url,form:{title:"Test form",description:"",fields:[{index:0,kind:"text",label:"Title",required:true}],buttons:[{text:"Submit",role:"submit",disabled:false}],fileRequirements:[],hasFormElement:true},diagnostics:{loadState:"loaded"}} as unknown as ReadResult;
describe("White Rabbit owner API", () => {
  it("refuses anonymous and malformed requests; inspects only the stored form; deduplicates IDs", async () => {
    const app=Fastify();
    const run=vi.fn(async (args: string[]) => args[0] === "--list" ? { count: 1, items: [call], errors: [] } : args[0] === "--skip" ? args.slice(1) : ["folder"]);
    const inspect=vi.fn(async (_call: typeof call, _force?: boolean)=>({state:"read"}));
    registerWhiteRabbitRoutes(app, fn => async (req, reply) => {
      const identity = { kind: req.headers.authorization === "test-owner" ? "owner" : "anonymous" } as AgentIdentity;
      try { return await fn({} as AgentOps,identity,req,reply); } catch { return reply.code(401).send({error:"owner required"}); }
    }, identity=>{ if(identity.kind!=="owner") throw new Error("owner required"); },run,inspect as any);
    expect((await app.inject({url:"/api/agent-ops/white-rabbit"})).statusCode).toBe(401);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/inspect-form",payload:{id}})).statusCode).toBe(401);
    expect(run).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    const headers={authorization:"test-owner"};
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/inspect-form",headers,payload:{id,url:"http://localhost/"}})).statusCode).toBe(400);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/prepare",headers,payload:{ids:["--help"]}})).statusCode).toBe(400);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/inspect-form",headers,payload:{id}})).json()).toEqual({ok:true,form:{state:"read"}});
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/prepare",headers,payload:{ids:[id,id]}})).json()).toEqual({ok:true,folders:["folder"]});
    expect(inspect.mock.calls).toEqual([[call,true],[call]]);
    expect(run.mock.calls).toEqual([[["--list"]],[["--list"]],[["--prepare",id]]]);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/skip",payload:{ids:[id]}})).statusCode).toBe(401);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/skip",headers,payload:{ids:["--list"]}})).statusCode).toBe(400);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/skip",headers,payload:{ids:[id,id]}})).json()).toEqual({ok:true,skipped:[id]});
    expect(run.mock.calls.at(-1)).toEqual([["--skip",id]]);
    await app.close();
  });
  it("caches read-only fields, flags incomplete pages and errors",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"rabbit-form-"));
    try {
      expect(formUrl("file:///test")).toBeUndefined();
      expect(formUrl("https://user:pass@example.org")).toBeUndefined();
      const reader=vi.fn(async()=>fixture);
      const snapshot=await readRabbitForm(dir,call,reader);
      expect(snapshot?.state).toBe("read");
      expect(snapshot?.form?.fields[0].label).toBe("Title");
      expect(await readRabbitForm(dir,call,reader)).toEqual(snapshot);
      expect(reader).toHaveBeenCalledTimes(1);
      const partial={...fixture,formNote:"Next requires input"};
      expect(snapshotFrom(partial,call).state).toBe("partial");
      expect(snapshotFrom({...fixture,ok:false,error:{code:"captcha",message:"captcha"}},call).state).toBe("unavailable");
    } finally { await rm(dir,{recursive:true,force:true}); }
  });
});
