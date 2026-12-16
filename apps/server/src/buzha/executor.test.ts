import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BuzhaExecutor } from "./executor";
import { BuzhaTools, BUZHA_TOOLS } from "./tools";
import { AgentRegistry } from "../agent-ops/agents";
import { AgentOpsStore } from "../agent-ops/store";
import { AgentTaskService, buildTaskPrompt } from "../agent-ops/tasks";
import { LockManager } from "../agent-ops/locks";
import { QuotaLedger } from "../agent-ops/quota-ledger";
import { ResourceDispatcher } from "../agent-ops/resources";
import { defaultComputerModeState, effectiveComputerMode } from "../agent-ops/computer-mode";
import type { AgentTask, TaskSpec } from "../agent-ops/types";

const dirs: string[] = [], services: AgentTaskService[] = [];
afterEach(async () => { for (const s of services.splice(0)) { s.close(); await s.drain(); } for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5 }); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "buzha-agent-")); dirs.push(dir); const workspace = join(dir, "work"); await mkdir(workspace);
  let bridgeCalls = 0, modelCalls = 0, processedObservation = false, browserLockSeen = false;
  const locks = new LockManager();
  const tools = new BuzhaTools({ bridge: async name => { bridgeCalls++; return name === "bridge_status" ? { status: "ok" } : { available: true, sessions: [{ id: "default", profile_directory: "Profile 13", available: true }] }; } });
  const model = { provider: "chatgpt_subscription", providerModelId: "controlled-model", displayName: "Controlled model", runtimeId: "subscription", contextTokens: 100000 };
  const adapter = new BuzhaExecutor("codex", { tools, model: async () => model, memory: async () => ({ identity: "Бужа, постоянная помощница", model: "auto", messages: [], jobs: [], tasks: [] }),
    runText: async (_model, prompt) => {
      browserLockSeen ||= locks.list().some(lock => lock.key === "browser:snarkbridge:profile-13");
      modelCalls++;
      if (modelCalls % 2) return { ok: true, actualModel: "real-model-id", text: JSON.stringify({ actions: [{ tool: "bridge_status", arguments: {} }, { tool: "browser_sessions", arguments: {} }], done: false, summary: "Читаю реальные инструменты" }) };
      processedObservation ||= prompt.includes('\\"status\\":\\"ok\\"');
      expect(prompt).toContain('"plans":[{"actions":');
      expect(prompt).toContain("Текущий шаг инструментального цикла: 2");
      const complete = prompt.includes("Это ПРОДОЛЖЕНИЕ");
      return { ok: true, actualModel: "real-model-id", text: JSON.stringify({ actions: [{ tool: "workspace_write", arguments: { path: "answer.md", content: complete ? "SnarkBridge: ok\nProfile 13\nПроверено" : "SnarkBridge: ok" } }], done: true, summary: complete ? "Исправила недочёт по фактическим ответам инструментов" : "готово" }) };
    } });
  const store = new AgentOpsStore(join(dir, "store")), registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 5) }), ledger = new QuotaLedger(), mode = async () => effectiveComputerMode(defaultComputerModeState());
  ledger.recordQuotaReport("codex_cli", { source: "controlled Buzha fixture", windows: [{ id: "five_hour", label: "fixture session", usedPercent: 0 }, { id: "week", label: "fixture week", usedPercent: 0 }] });
  const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured" as const, reasons: [], signals: [] }), telemetry: async () => ({ memory: { totalMiB: 64000, freeMiB: 50000, usedMiB: 14000 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
  const service = new AgentTaskService({ store, registry, ledger, dispatcher, locks, adapters: [adapter], mode, apiUrl: "http://127.0.0.1:1", worktreeRoot: join(dir, "worktrees"), tickMs: 60000, toolCheck: (task, check) => tools.check(task, check) }); await service.init(); services.push(service);
  const spec: TaskSpec = { actor: "buzha", goal: "Проверь инструменты и полный локальный ответ", tools: BUZHA_TOOLS, workspace, permissions: { fileWrite: true, shell: "tests", network: false }, requirements: { kind: "agent_tool", quality: "high" },
    checks: [{ type: "tool", tool: "bridge_status", json: { path: "status", equals: "ok" } }, { type: "tool_used", tool: "browser_sessions" }, { type: "file_contains", path: "answer.md", text: "Проверено" }],
    criteria: [{ id: "bridge", description: "Независимый ответ инструмента", review: "machine", checkIndexes: [0] }, { id: "tool_cycle", description: "Модель вызвала рабочую сессию", review: "machine", checkIndexes: [1] }, { id: "complete", description: "Полный ответ", review: "machine", checkIndexes: [2] }], retry: { delayMs: 10, maxDelayMs: 100, maxAttempts: 3 }, budget: { subscriptionRuns: 6, wallMinutes: 3, maxTurns: 4 }, allowedExecutors: [adapter.id] };
  return { service, registry, spec, tools, workspace, modelCalls: () => modelCalls, bridgeCalls: () => bridgeCalls, processed: () => processedObservation, browserLockSeen: () => browserLockSeen };
}
async function until(service: AgentTaskService, id: string) { for (let n = 0; n < 500; n++) { service.kick(); await service.settle(); const task = service.get(id)!; if (["verified", "blocked", "failed"].includes(task.state)) return task; await new Promise(r => setTimeout(r, 10)); } throw new Error(service.get(id)?.reason); }
describe("persistent Buzha executor and shared Acceptor", () => {
  it("reserves the actual local runtime once and rechecks owner priority before every generation",async()=>{
    const f=await fixture();let admitted=0,generated=0;
    const actor=new BuzhaExecutor("local",{model:async()=>({provider:"local_openai",providerModelId:"qwen",displayName:"Qwen",runtimeId:"ollama",contextTokens:8192}),tools:f.tools,memory:async()=>({}),beforeInference:async()=>++admitted===1?{allowed:true}:{allowed:false,reason:"Owner needs GPU"},runText:async()=>{generated++;return {ok:true,text:JSON.stringify({actions:[{tool:"bridge_status",arguments:{}}],done:false,summary:"Read"})};}});
    expect(actor.resourceRequest({} as AgentTask,{installed:true,authenticated:true,runtimeId:"ollama",source:"test",checkedAt:""})).toMatchObject({class:"heavy",runtimeId:"ollama"});
    const result=await actor.run({task:{id:"test",agentId:"app:buzha",spec:f.spec,attempts:[{n:1}]} as AgentTask,prompt:"Read bridge",brief:"",workdir:f.workspace,env:{},signal:new AbortController().signal,timeoutMs:10000,maxTurns:3,log:()=>{},onPid:()=>{}});
    expect(result.waitForResources).toBe("Owner needs GPU");expect(generated).toBe(1);expect(admitted).toBe(2);
  });
  it("persists action reservations before dispatch and prevents a new action while outcome is unknown", async () => {
    const f = await fixture(); f.service.close();
    const { task } = await f.service.submit(f.registry.app("buzha", "Бужа"), f.spec);
    // Controlled service-state fixture; no actual executor or external action.
    task.state = "running"; task.executor = "buzha_codex"; task.attempts = [{ n: 1, executor: "buzha_codex", startedAt: new Date().toISOString(), toolCalls: [] }];
    expect((await f.service.toolEffect(task.id, "browser_click", "tool:first", "begin")).execute).toBe(true);
    expect((await f.service.toolEffect(task.id, "browser_click", "tool:first", "begin")).execute).toBe(false);
    await expect(f.service.toolEffect(task.id, "browser_click", "tool:second", "begin")).rejects.toThrow(/неизвестным исходом/);
    await f.service.toolEffect(task.id, "browser_click", "tool:first", "reconcile"); expect(task.effects?.[0].state).toBe("unknown");
    await f.service.toolEffect(task.id, "browser_click", "tool:first", "refused", "Central guard proved no dispatch");
    expect((await f.service.toolEffect(task.id, "browser_click", "tool:second", "begin")).execute).toBe(true);
    task.attempts[0].toolCalls!.push({ id: "receipt", effectKey: "tool:second", attempt: 1, tool: "browser_click", arguments: {}, at: new Date().toISOString(), ok: true, result: { action: "clicked" } });
    await f.service.toolEffect(task.id, "browser_click", "tool:second", "reconcile");
    const repeated = await f.service.toolEffect(task.id, "browser_click", "tool:second", "begin"); expect(repeated.execute).toBe(false); expect(repeated.state).toBe("confirmed"); expect(repeated.result).toEqual({ action: "clicked" });
    const saved = JSON.parse(await readFile(join(f.workspace, "..", "store", "tasks", task.id, "task.json"), "utf8")); expect(saved.effects.map((e: any) => e.state)).toEqual(["refused", "confirmed"]);
  });
  it.each(["reserved", "confirmed", "refused"])("ignores a late non-dispatch notice after a %s receipt", async state => {
    const f = await fixture(); f.service.close();
    const { task } = await f.service.submit(f.registry.app("buzha", "Бужа"), f.spec);
    task.state = "running"; task.executor = "buzha_codex";
    task.attempts = [{ n: 1, executor: "buzha_codex", startedAt: new Date().toISOString(), toolCalls: [] }];
    const key = "tool:late";
    const request = (phase: "begin" | "reconcile" | "refused", reason?: string) =>
      f.service.toolEffect(task.id, "browser_click", key, phase, reason);
    expect((await request("begin")).execute).toBe(true);
    if (state === "refused") {
      await request("refused", "Central guard proved no dispatch");
    } else {
      task.attempts[0].toolCalls!.push({ id: "receipt", effectKey: key, attempt: 1, tool: "browser_click",
        arguments: {}, at: new Date().toISOString(), ok: true, result: { action: "clicked" } });
      if (state === "confirmed") await request("reconcile");
    }
    await request("refused", "Browser action not dispatched: late response");
    const repeated = await request("begin");
    expect(repeated.execute).toBe(false);
    expect(repeated.state).toBe(state === "refused" ? "refused" : "confirmed");
    const saved = JSON.parse(await readFile(join(f.workspace, "..", "store", "tasks", task.id, "task.json"), "utf8"));
    expect(saved.effects[0].state).toBe(repeated.state);
  });

  it("does not release a previously deferred action while a different outcome is unknown", async () => {
    const f = await fixture(); f.service.close();
    const { task } = await f.service.submit(f.registry.app("buzha", "Бужа"), f.spec);
    task.state = "running"; task.executor = "buzha_codex";
    task.attempts = [{ n: 1, executor: "buzha_codex", startedAt: new Date().toISOString(), toolCalls: [] }];
    const begin = (key: string) => f.service.toolEffect(task.id, "browser_click", key, "begin");
    expect((await begin("tool:retry")).execute).toBe(true);
    await f.service.toolEffect(task.id, "browser_click", "tool:retry", "refused", "Browser action not dispatched: read failed");
    expect((await begin("tool:other")).execute).toBe(true);
    await f.service.toolEffect(task.id, "browser_click", "tool:other", "reconcile");
    expect(task.effects?.[1].state).toBe("unknown");
    await expect(begin("tool:retry")).rejects.toMatchObject({ code: "UNKNOWN_EFFECT" });
    expect(task.effects?.[0].state).toBe("pending");
  });

  it("a click the bridge proved was never sent can run again after a fresh read (12.11.2026 wizard button)", async () => {
    const f = await fixture(); f.service.close();
    const { task } = await f.service.submit(f.registry.app("buzha", "Бужа"), f.spec);
    task.state = "running"; task.executor = "buzha_codex"; task.attempts = [{ n: 1, executor: "buzha_codex", startedAt: new Date().toISOString(), toolCalls: [] }];
    expect((await f.service.toolEffect(task.id, "browser_click", "tool:next", "begin")).execute).toBe(true);
    await f.service.toolEffect(task.id, "browser_click", "tool:next", "refused", "Browser action not dispatched: the target could not be read before click");
    expect(task.effects?.[0].state).toBe("pending");
    expect((await f.service.toolEffect(task.id, "browser_click", "tool:next", "begin")).execute).toBe(true);
    // An ordinary refusal stays final for its key.
    await f.service.toolEffect(task.id, "browser_click", "tool:next", "refused", "Central guard proved no dispatch");
    expect(task.effects?.[0].state).toBe("refused");
    expect((await f.service.toolEffect(task.id, "browser_click", "tool:next", "begin")).execute).toBe(false);
  });
  it("performs tools, consumes observations, automatically repairs and is independently accepted", async () => {
    const f = await fixture(); const { task } = await f.service.submit(f.registry.app("buzha", "Бужа"), f.spec);
    const final = await until(f.service, task.id); expect(final.state).toBe("verified"); expect(final.attempts).toHaveLength(2); expect(final.reviews?.map(r => r.decision)).toEqual(["continue", "accept"]);
    expect(f.processed()).toBe(true); expect(f.modelCalls()).toBe(4); expect(f.bridgeCalls()).toBeGreaterThanOrEqual(6); expect(final.attempts.every(a => a.provider === "chatgpt_subscription" && a.model === "real-model-id")).toBe(true);
    expect(f.browserLockSeen()).toBe(true);
    expect(f.service.budgetUsage(final).subscriptionRunsUsed).toBe(4); expect(await readFile(join(f.workspace, "answer.md"), "utf8")).toContain("Проверено");
  });
  it("preserves scope and refuses another profile or a write outside the workspace", async () => {
    const f = await fixture(); const task = { id: "test", agentId: "app:buzha", workdir: f.workspace, spec: f.spec } as AgentTask;
    await expect(f.tools.invoke(task, "workspace_write", { path: "../identity.md", content: "changed" })).rejects.toThrow();
    const wrong = new BuzhaTools({ bridge: async () => ({ sessions: [{ id: "default", available: true, profile_directory: "Default" }] }) });
    await expect(wrong.invoke(task, "browser_tabs", { session_id: "other" })).rejects.toThrow(/Profile 13/);
    await expect(f.tools.invoke({ ...task, agentId: "app:other" }, "bridge_status", {})).rejects.toThrow();
    expect((await f.tools.check(task, { type: "tool", tool: "workspace_write", arguments: { path: "x", content: "x" }, json: { path: "written", equals: true } })).ok).toBe(false);
  });
  it("does not accept a narrative response as tool capability", async () => {
    const f = await fixture(); const actor = new BuzhaExecutor("codex", { model: async () => ({ provider: "chatgpt_subscription", providerModelId: "x", displayName: "x", runtimeId: "subscription", contextTokens: 100000 }), tools: f.tools, memory: async () => ({}), runText: async () => ({ ok: true, text: "Готово, я всё сделала" }) });
    const result = await actor.run({ task: { agentId: "app:buzha", spec: f.spec, attempts: [{ n: 1 }] } as AgentTask, prompt: "test", brief: "", workdir: f.workspace, env: {}, signal: new AbortController().signal, timeoutMs: 10000, maxTurns: 2, remainingSubscriptionRuns: 2, log: () => {}, onPid: () => {} });
    expect(result.ok).toBe(false); expect(result.message).toContain("не подтверждена"); expect(f.bridgeCalls()).toBe(0);
  });
  it("a refused read is an unavailable channel, not the end of the cycle; the same refusal twice stops (E3, 10.11.2026)", async () => {
    const f = await fixture(); const calls: string[] = [];
    const tools = new BuzhaTools({ bridge: async name => { calls.push(name); if (name === "browser_sessions") return { sessions: [{ id: "default", profile_directory: "Profile 13", available: true }] };
      if (name === "browser_snapshot") throw new Error("Browser command operation_refused_or_unknown; inspect the page before another attempt"); return { status: "ok" }; } });
    const actor = (plans: Array<{ actions: Array<{ tool: string; arguments: Record<string, unknown> }>; done: boolean }>) => { let turn = 0; const seen: string[] = [];
      return { seen, run: () => new BuzhaExecutor("codex", { tools, model: async () => ({ provider: "chatgpt_subscription", providerModelId: "fixture", displayName: "fixture", runtimeId: "subscription", contextTokens: 100000 }), memory: async () => ({}),
        runText: async (_m, prompt) => { seen.push(prompt); return { ok: true, text: JSON.stringify({ ...plans[Math.min(turn++, plans.length - 1)], summary: "fixture" }) }; } })
        .run({ task: { id: "read", agentId: "app:buzha", spec: f.spec, attempts: [{ n: 1 }] } as AgentTask, prompt: "cycle", brief: "", workdir: f.workspace, env: {}, signal: new AbortController().signal, timeoutMs: 10000, maxTurns: 4, remainingSubscriptionRuns: 4, log: () => {}, onPid: () => {} }) }; };
    const snapshot = { tool: "browser_snapshot", arguments: { tab_id: "7" } }, status = { tool: "bridge_status", arguments: {} };
    const goesOn = actor([{ actions: [snapshot, status], done: false }, { actions: [{ tool: "workspace_write", arguments: { path: "answer.md", content: "Telegram: непроверен" } }], done: true }]);
    const first = await goesOn.run();
    expect(first.ok).toBe(true); expect(calls).toContain("bridge_status"); expect(goesOn.seen[1]).toContain("канал сейчас недоступен");
    const twice = actor([{ actions: [snapshot], done: false }, { actions: [snapshot], done: false }]);
    const second = await twice.run();
    expect(second.ok).toBe(false); expect(second.message).toMatch(/browser_snapshot: operation_refused_or_unknown повторно/);
  });
  it("a click the bridge did not send is read again, not treated as an unknown outcome; twice in one attempt stops (12.11.2026)", async () => {
    const f = await fixture(); let clicks = 0, alwaysRefuse = false;
    const notSent = "Browser action not dispatched: the target could not be read before click (Browser command operation_refused_or_unknown; inspect the page before another attempt)";
    const tools = { invoke: async (_task: AgentTask, name: string) => { if (name === "browser_click") { clicks++; if (clicks === 1 || alwaysRefuse) throw new Error(notSent); return { action: "clicked" }; } return { status: "ok" }; }, reconcile: async () => undefined } as unknown as BuzhaTools;
    const actor = (plans: Array<{ actions: Array<{ tool: string; arguments: Record<string, unknown> }>; done: boolean }>) => { let turn = 0; const seen: string[] = [];
      return { seen, run: () => new BuzhaExecutor("codex", { tools, model: async () => ({ provider: "chatgpt_subscription", providerModelId: "fixture", displayName: "fixture", runtimeId: "subscription", contextTokens: 100000 }), memory: async () => ({}),
        runText: async (_m, prompt) => { seen.push(prompt); return { ok: true, text: JSON.stringify({ ...plans[Math.min(turn++, plans.length - 1)], summary: "fixture" }) }; } })
        .run({ task: { id: "click", agentId: "app:buzha", spec: f.spec, attempts: [{ n: 1 }] } as AgentTask, prompt: "wizard", brief: "", workdir: f.workspace, env: {}, signal: new AbortController().signal, timeoutMs: 10000, maxTurns: 4, remainingSubscriptionRuns: 4, log: () => {}, onPid: () => {} }) }; };
    const click = { tool: "browser_click", arguments: { tab_id: "7", selector: "#next" } };
    const recovers = actor([{ actions: [click], done: false }, { actions: [{ tool: "browser_snapshot", arguments: { tab_id: "7" } }, click], done: false }, { actions: [{ tool: "workspace_write", arguments: { path: "answer.md", content: "ok" } }], done: true }]);
    const first = await recovers.run();
    expect(first.ok).toBe(true); expect(clicks).toBe(2); expect(recovers.seen[1]).toContain("НЕ выполнено");
    alwaysRefuse = true;
    const twice = await actor([{ actions: [click], done: false }, { actions: [click], done: false }]).run();
    expect(twice.ok).toBe(false); expect(twice.message).toMatch(/дважды не отправлен/);
  });
  it("uses managed effect reservations inside Buzha tools without requesting an unavailable manual API",async()=>{
    const f=await fixture(),events:string[]=[];
    const task={id:"managed",title:"Managed write",agentId:"app:buzha",executor:"buzha_codex",spec:f.spec,attempts:[{n:5}],effects:[{key:"tool:old",state:"confirmed"}]} as AgentTask;
    const prompt=buildTaskPrompt(task);
    expect(prompt).not.toContain("/effects/{key}");
    expect(buildTaskPrompt({...task,executor:"codex_cli"})).toContain("/effects/{key}");
    const tools=new BuzhaTools({bridge:async name=>{if(name==="browser_sessions")return{sessions:[{id:"default",profile_directory:"Profile 13",available:true}]};events.push("dispatch");return{action:"clicked",status:"dispatched"};},effect:async(_task,_key,phase)=>{events.push(phase);return{execute:phase==="begin",state:phase==="begin"?"started":"confirmed"};}});
    const actor=new BuzhaExecutor("codex",{tools,model:async()=>({provider:"chatgpt_subscription",providerModelId:"fixture",displayName:"fixture",runtimeId:"subscription",contextTokens:100000}),memory:async()=>({}),runText:async(_model,text)=>{
      expect(text).toContain("резервирует действие автоматически");
      expect(text).toContain('browser_prepare_action {action,tab_id,selector?,value?,root?,path?}');
      return{ok:true,text:JSON.stringify({actions:[{tool:"browser_click",arguments:{tab_id:"12",selector:"#save"}}],done:true,summary:"Command receipt only; independent acceptance still required"})};
    }});
    const result=await actor.run({task,prompt,brief:"",workdir:f.workspace,env:{},signal:new AbortController().signal,timeoutMs:10000,maxTurns:1,remainingSubscriptionRuns:1,log:()=>{},onPid:()=>{}});
    expect(result.ok).toBe(true);expect(events).toEqual(["begin","dispatch","reconcile"]);
  });
});
