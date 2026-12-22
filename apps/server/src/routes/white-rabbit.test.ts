import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerWhiteRabbitRoutes } from "./white-rabbit";
import { RabbitModels } from "./white-rabbit-models";
import type { SubscriptionModelOptions } from "../services/subscription-models";
import { formUrl, readRabbitForm, snapshotFrom } from "./white-rabbit-form";
import type { ReadResult } from "../services/snarkbrowser/service";
import type { AgentOps } from "../agent-ops";
import type { AgentIdentity } from "../agent-ops/types";
const id="1234567890abcdef";
const url="https://example.org/form";
const call={id,form_url:url,status:"new"};
const fixture={ok:true,finalUrl:url,form:{title:"Test form",description:"",fields:[{index:0,kind:"text",label:"Title",required:true}],buttons:[{text:"Submit",role:"submit",disabled:false}],fileRequirements:[],hasFormElement:true},diagnostics:{loadState:"loaded"}} as unknown as ReadResult;
const models: SubscriptionModelOptions = {
  "claude-subscription": { models: [{ id: "opus", label: "Opus", efforts: ["low", "high"], available: true }] },
  "codex-subscription": { models: [{ id: "default", label: "По умолчанию Codex CLI", efforts: [], available: true }], error: "список неполный" }
};
const guard = (fn: any) => async (req: any, reply: any) => {
  const identity = { kind: req.headers.authorization === "test-owner" ? "owner" : "anonymous" } as AgentIdentity;
  try { return await fn({} as AgentOps, identity, req, reply); } catch { return reply.code(401).send({ error: "owner required" }); }
};
const owner = (identity: AgentIdentity) => { if (identity.kind !== "owner") throw new Error("owner required"); };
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
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/prepare",headers,payload:{ids:[id,id]}})).json()).toEqual({ok:true,folders:["folder"],started:[id]});
    expect(inspect.mock.calls).toEqual([[call,true],[call]]);
    await vi.waitFor(() => expect(run.mock.calls).toEqual([[["--list"]],[["--list"]],[["--folders",id]],[["--generate",id]]]));
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/skip",payload:{ids:[id]}})).statusCode).toBe(401);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/skip",headers,payload:{ids:["--list"]}})).statusCode).toBe(400);
    expect((await app.inject({method:"POST",url:"/api/agent-ops/white-rabbit/skip",headers,payload:{ids:[id,id]}})).json()).toEqual({ok:true,skipped:[id]});
    expect(run.mock.calls.at(-1)).toEqual([["--skip",id]]);
    await app.close();
  });
  it("writes drafts beside the page, one by one, and never starts the same one twice", async () => {
    const app = Fastify(), headers = { authorization: "test-owner" }, second = "fedcba0987654321", ends: Array<(error?: Error) => void> = [];
    const run = vi.fn(async (args: string[]) => {
      if (args[0] === "--generate") return new Promise((resolve, reject) => ends.push(error => error ? reject(error) : resolve({ state: "generated" })));
      return args[0] === "--list" ? { count: 2, items: [{ id, status: "new" }, { id: second, status: "draft" }], errors: [] } : ["folder"];
    });
    registerWhiteRabbitRoutes(app, guard, owner, run, vi.fn() as any);
    const post = async (payload: object) => (await app.inject({ method: "POST", url: "/api/agent-ops/white-rabbit/prepare", headers, payload })).json();
    const list = async () => (await app.inject({ url: "/api/agent-ops/white-rabbit", headers })).json();
    expect(await post({ ids: [id, second], rewrite: true })).toMatchObject({ started: [id, second] });
    // The page answers while the model is still writing.
    expect(await list()).toMatchObject({ count: 2, writing: [id], waiting: [second] });
    expect(await post({ ids: [id, second] })).toMatchObject({ started: [] });
    ends[0]!(new Error("модель не ответила"));
    await vi.waitFor(async () => expect(await list()).toMatchObject({ writing: [second], waiting: [], failures: { [id]: "модель не ответила" } }));
    ends[1]!();
    await vi.waitFor(async () => expect(await list()).toMatchObject({ writing: [], waiting: [] }));
    expect(run.mock.calls.filter(([args]) => args[0] === "--generate")).toEqual([[["--generate", id, "--rewrite"]], [["--generate", second, "--rewrite"]]]);
    await app.close();
  });
  it("asks the owner about the work and writes only after his answer", async () => {
    const app = Fastify(), headers = { authorization: "test-owner" }, run = vi.fn(async (args: string[]): Promise<unknown> => {
      if (args[0] === "--decide" && args[2]!.includes("старый")) throw new Error("Такого варианта нет");
      return args[0] === "--list" ? { count: 1, items: [{ id, status: "draft" }], errors: [] } : ["folder"];
    });
    registerWhiteRabbitRoutes(app, guard, owner, run, vi.fn() as any);
    const post = (path: string, payload: object, h: Record<string, string> = headers) => app.inject({ method: "POST", url: "/api/agent-ops/white-rabbit" + path, headers: h, payload });
    for (const path of ["/consult", "/decide"]) expect((await post(path, { id, text: "x" }, {})).statusCode).toBe(401);
    expect(run).not.toHaveBeenCalled();
    expect((await post("/consult", { id })).json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(run.mock.calls.at(-1)).toEqual([["--generate", id, "--consult"]]));
    for (const bad of [{ id }, { id, text: "  " }, { id, option: -1 }, { id: "--help", option: 0 }]) expect((await post("/decide", bad)).statusCode).toBe(400);
    expect((await post("/decide", { id, option: 1, text: "Только плоская" })).json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(run.mock.calls.slice(-2)).toEqual([[["--decide", id, '--answer={"option":1,"text":"Только плоская"}']], [["--generate", id]]]));
    const before = run.mock.calls.length;
    expect((await post("/decide", { id, text: "старый" })).statusCode).toBe(409);
    expect(run.mock.calls.length).toBe(before + 1); // refused: nothing is written
    await app.close();
  });
  it("saves the owner's models from the live lists only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rabbit-models-"));
    try {
      const app = Fastify(), headers = { authorization: "test-owner" }, url = "/api/agent-ops/white-rabbit/models";
      registerWhiteRabbitRoutes(app, guard, owner, vi.fn(), vi.fn() as any, new RabbitModels(dir, async () => models));
      const put = (payload: object, h: Record<string, string> = headers) => app.inject({ method: "PUT", url, headers: h, payload });
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await put({ role: "drafts", choice: null }, {})).statusCode).toBe(401);
      expect((await app.inject({ url, headers })).json()).toMatchObject({ choices: { drafts: null, triage: null }, defaults: { drafts: { model: "opus" }, triage: { model: "default" } } });
      expect((await put({ role: "drafts", choice: { provider: "claude-subscription", model: "opus", effort: "high" } })).json()).toMatchObject({ ok: true, choice: { model: "opus", effort: "high" } });
      for (const bad of [{ role: "drafts", choice: { provider: "claude-subscription", model: "gone" } }, { role: "drafts", choice: { provider: "claude-subscription", model: "opus", effort: "max" } },
        { role: "drafts", choice: { provider: "openrouter", model: "x" } }, { role: "other", choice: null }]) expect((await put(bad)).statusCode).toBe(400);
      await put({ role: "triage", choice: { provider: "claude-subscription", model: "opus" } });
      const saved = JSON.parse(await readFile(join(dir, "models.json"), "utf8"));
      expect(saved).toMatchObject({ drafts: { provider: "claude-subscription", model: "opus", effort: "high" }, triage: { model: "opus" } });
      await put({ role: "triage", choice: null });
      expect((await app.inject({ url, headers })).json().choices).toMatchObject({ drafts: { effort: "high" }, triage: null });
      await writeFile(join(dir, "models.json"), "{broken");
      expect((await app.inject({ url, headers })).json().choices).toEqual({ drafts: null, triage: null });
      await app.close();
    } finally { await rm(dir, { recursive: true, force: true }); }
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
