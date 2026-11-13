import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { createAgentOps } from "./index";
import { AgentOpsStore } from "./store";
import { QuotaLedger } from "./quota-ledger";
import { ActivityMonitor } from "./activity";
import { localWorkspaceProofs } from "./local-workspace-proof";
import { JabberwockExecutor, workspaceProofKey } from "./jabberwock-executor";
import { JabberwockMemoryService } from "../jabberwock-memory/service";
import { RouteRunner } from "../jabberwock-memory/route-runner";
import { SupervisorBridge } from "../jabberwock-memory/supervisor-bridge";
import { SnarkRouteAtomicAgentRuntime } from "../jabberwock-memory/atomic-agent-runtime";

describe("ordinary durable capability qualification", () => {
  it("requires real scoped file/test tools and machine acceptance before enabling automatic routing; preserves the proof on restore", async () => {
    const dir=await mkdtemp(join(tmpdir(),"local-workspace-proof-")), store=new AgentOpsStore(dir), proofs=localWorkspaceProofs(store);
    const memory=new JabberwockMemoryService(":memory:");
    const model={provider:"local_openai",providerModelId:"controlled-tool-model",displayName:"Controlled model",runtimeId:"ollama",contextTokens:8192};
    let turn=0;
    const runtime=new SnarkRouteAtomicAgentRuntime({execute:async input=>{
      if(input.phase==="verification") return {response:JSON.stringify({content:JSON.stringify({verdict:"accepted",summary:"Read observed state and test receipt",evidence:["calc.cjs and package test"]}),tool_actions:[]}),metadata:{toolsUsed:["fs.read"]}};
      const tool_actions=++turn===1?[{name:"fs.read",arguments:{path:"calc.cjs"}},{name:"fs.read",arguments:{path:"test.cjs"}}]:turn===2?[{name:"fs.patch",arguments:{path:"calc.cjs",old:"a - b",new:"a + b"}}]:turn===3?[{name:"shell.exec",arguments:{script:"test"}}]:[];
      return {response:JSON.stringify({content:tool_actions.length?"Execute current step":"Actual tools completed",tool_actions})};
    }});
    // Verification itself uses a read-only atomic inspection, not the executor's assertion.
    let verificationTurn=0;
    const verification=new SnarkRouteAtomicAgentRuntime({execute:async()=>({response:JSON.stringify(++verificationTurn>1?{content:JSON.stringify({verdict:"accepted",summary:"Actual file inspected",evidence:["read calc.cjs"]}),tool_actions:[]}:{content:"Inspect",tool_actions:[{name:"fs.read",arguments:{path:"calc.cjs"}}]})})});
    const bridge=new SupervisorBridge(memory,{runtime,verificationRuntime:verification,router:{route:async()=>({mode:"fixed",model:model.providerModelId,provider:model.provider})}}),runner=new RouteRunner(memory,bridge);
    const adapter=new JabberwockExecutor({runtime:()=>({memory,runner}),pickModel:async()=>model,proof:proofs.read,saveProof:proofs.save,pollMs:5});
    await store.writeState("computer-mode",{manual:{mode:"free",setAt:new Date().toISOString(),by:"owner"}});
    const ops=await createAgentOps({directory:dir,workspaceRoots:[dir],adapters:[adapter],ledger:new QuotaLedger(),tickMs:25,activity:new ActivityMonitor(async()=>({at:new Date().toISOString(),ok:true,totalCpuPercent:0,processes:[],renders:[]}),60000),telemetry:async()=>({gpu:{name:"controlled",totalMiB:16384,usedMiB:0,freeMiB:16384,utilizationPercent:0},memory:{totalMiB:65536,usedMiB:1000,freeMiB:64536},cpuCount:16,capturedAt:new Date().toISOString()}),
      // No real GPU or free RAM: this proof must pass on any machine, so admission is a controlled fixture, not the host's actual hardware.
      runtimeAdmission:async()=>({allowed:true,requiresConfirmation:false,summary:"controlled fixture",blockers:[],warnings:[]})});
    try {
      expect((await adapter.probe()).workspaceVerified).toBe(false);
      const queued=await proofs.prepare(model,ops.tasks,ops.registry,dir);
      expect(queued).toBeDefined();
      await vi.waitFor(()=>{ const task=ops.tasks.get(queued!.id)!; expect(task.state, JSON.stringify({reason:task.reason,attempts:task.attempts,reviews:task.reviews})).toBe("verified"); },{timeout:15000});
      await vi.waitFor(async()=>expect((await adapter.probe()).workspaceVerified).toBe(true));
      const task=ops.tasks.get(queued!.id)!;
      expect(await readFile(join(task.workdir!,"calc.cjs"),"utf8")).toContain("a + b");
      expect(task.attempts[0].toolCalls?.filter(c=>c.ok).map(c=>c.tool)).toEqual(expect.arrayContaining(["fs.read","fs.patch","shell.exec"]));
      expect(task.result?.checks.every(c=>c.ok)).toBe(true);
      await store.updateState<Record<string,unknown>>("acceptor-calibration",{},value=>({...value,reviewer:{passed:true}}));
      await proofs.save(workspaceProofKey(model),{passed:false,taskId:task.id,at:new Date().toISOString()});
      await store.flush();
      expect(await localWorkspaceProofs(new AgentOpsStore(dir)).read(workspaceProofKey(model))).toMatchObject({passed:true,taskId:task.id});
      expect(await store.readState("acceptor-calibration",{})).toHaveProperty("reviewer");
      expect(await proofs.prepare(undefined,ops.tasks,ops.registry,dir)).toBeUndefined();
      expect(await proofs.prepare(model,ops.tasks,ops.registry,dir)).toBeUndefined();
    } finally {ops.close();await ops.tasks.drain();await runner.close();memory.close();await store.flush();await ops.store.flush();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});}
  },25000);
});
