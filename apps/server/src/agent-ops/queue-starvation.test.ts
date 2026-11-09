import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { AgentTaskService } from "./tasks";
import { AgentOpsStore } from "./store";
import { AgentRegistry } from "./agents";
import { QuotaLedger } from "./quota-ledger";
import { LockManager, workspaceLockKey } from "./locks";
import { ResourceDispatcher } from "./resources";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter } from "./executors";

describe("heavy queue fairness", () => {
  for (const blocker of ["memory", "workspace"] as const) it(`does not reserve the whole heavy queue for an older task blocked by ${blocker}`, async () => {
    const dir=await mkdtemp(join(tmpdir(),"queue-readiness-")), store=new AgentOpsStore(join(dir,"data"));
    const oldRoot=join(dir,"old"),newRoot=join(dir,"new");await mkdir(oldRoot);await mkdir(newRoot);
    let now=Date.now();
    const mode=async()=>effectiveComputerMode({...defaultComputerModeState(),manual:{mode:"free",by:"test",setAt:new Date(now).toISOString()}});
    const registry=new AgentRegistry([dir],{secret:Buffer.alloc(32,7)}), agent=registry.mcpClient("readiness-test"), locks=new LockManager();
    const adapter:ExecutorAdapter={id:"local_route",label:"controlled heavy executor",profile:{kinds:["analysis"],quality:"normal",editsFiles:true,shell:false,pause:"stage_boundary",costTier:"local",order:0,maxContextTokens:8192},probe:async()=>({installed:true,authenticated:null,source:"test",checkedAt:new Date(now).toISOString()}),
      resourceRequest:task=>({class:"heavy",vramMiB:blocker==="memory"&&task.workdir===oldRoot?16000:1024,ramMiB:128,cpuSlots:1}),run:vi.fn(async ctx=>{await writeFile(join(ctx.workdir!,"result.txt"),"done");return{ok:true,message:"done"};})};
    const dispatcher=new ResourceDispatcher({now:()=>now,mode,ownerActivity:async()=>({busy:false,confidence:"measured",reasons:[],signals:[]}),telemetry:async()=>({gpu:{name:"controlled",totalMiB:16384,usedMiB:2000,freeMiB:14384,utilizationPercent:0},memory:{totalMiB:65536,usedMiB:1000,freeMiB:64536},cpuCount:16,capturedAt:new Date(now).toISOString()})});
    const service=new AgentTaskService({store,registry,ledger:new QuotaLedger(),locks,dispatcher,adapters:[adapter],mode,apiUrl:"http://127.0.0.1:4317",worktreeRoot:join(dir,"trees"),tickMs:25,now:()=>now});
    await service.init();
    if(blocker==="workspace")locks.tryAcquire([workspaceLockKey(oldRoot)],{taskId:"unrelated-active-task",agentId:"other"});
    const spec=(workspace:string)=>({goal:"Readiness check",workspace,executor:"local_route",requirements:{kind:"analysis" as const,quality:"normal" as const},permissions:{fileWrite:true,shell:"none" as const,network:false},checks:[{type:"file_contains" as const,path:"result.txt",text:"done"}]});
    try{
      const older=(await service.submit(agent,spec(oldRoot))).task;
      await vi.waitFor(()=>expect(older.state).toBe("waiting_resources"));
      older.waiting = { since: new Date(now).toISOString(), minutes: 20, resourceMinutes: 20, pausedMinutes: 0 };
      const younger=(await service.submit(agent,spec(newRoot))).task;
      await vi.waitFor(()=>expect(younger.state, younger.reason).toBe("verified"),{timeout:3000});
      expect(older.state).toBe("waiting_resources");
      expect(older.attempts).toHaveLength(0);
      expect(adapter.run).toHaveBeenCalledTimes(1);
    }finally{service.close();await service.drain();await store.flush();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});}
  });
});
