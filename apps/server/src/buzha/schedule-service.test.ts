import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "../agent-ops/agents";
import { BuzhaAgentService } from "./service";
import { BUZHA_EXTERNAL_SCHEDULES } from "./schedules";
const dirs:string[]=[];
afterEach(async()=>{for(const dir of dirs.splice(0)) await rm(dir,{recursive:true,force:true,maxRetries:3});});
async function fixture(){
  const dir=await mkdtemp(join(tmpdir(),"buzha-schedules-"));dirs.push(dir);
  const registry=new AgentRegistry([dir],{secret:Buffer.alloc(32,1)}), owner=registry.owner(), source=registry.mcpClient("chatgpt-source-fixture");
  const works:any[]=[],messages:any[]=[], tasks=new Map<string,any>();let schedule=JSON.stringify(BUZHA_EXTERNAL_SCHEDULES), calls=0;
  const service=new BuzhaAgentService({registry,workspace:id=>join(dir,String(id)),tasks:{
    list:()=>[...tasks.values()], get:(id:string)=>tasks.get(id),budgetUsage:()=>({}),chainBudget:()=>({}),probeSnapshot:()=>new Map(),
    submit:async(identity:any,spec:any,options?:{scheduleJobId?:string|null})=>{const old=[...tasks.values()].find(t=>t.spec.idempotencyKey===spec.idempotencyKey);if(old)return{task:old,deduplicated:true};const id=`task-${++calls}`,task={id,chain:{rootTaskId:id},agentId:identity.id,scheduleJobId:options?.scheduleJobId,spec,state:"queued",reason:"fixture",attempts:[],effects:[]};tasks.set(task.id,task);return{task,deduplicated:false};}
  } as any,memory:async(path?:string,body?:any)=>{
    if(!path)return {agent_schedule:schedule,agent_work:works,messages};
    if(path==="/api/agent/schedules"){schedule=JSON.stringify(body);return {ok:true};}
    if(path==="/api/agent/inbox"){let row=works.find(w=>w.request_key===body.requestKey);if(row)return row;row={request_key:body.requestKey,payload:JSON.stringify(body),user_message_id:works.length+1};works.push(row);return row;}
    if(path==="/api/agent/bind"){works.find(w=>w.request_key===body.requestKey).task_id=body.taskId;return {ok:true};}
    return {ok:true};
  }});
  const input={automationId:BUZHA_EXTERNAL_SCHEDULES.flows[0].automationId,scheduledFor:"2026-10-30T00:07:50Z",content:"Controlled fixture, no actual scheduled work"};
  return {service,owner,source,input,tasks,works,messages,calls:()=>calls};
}
describe("ChatGPT source handoff uses the shared queue, never a second clock",()=>{
  it("shows the latest actual worker run even when its task was created earlier",async()=>{
    const f=await fixture();
    const task=(id:string,model:string,at:string,state="verified")=>({id,chain:{rootTaskId:id},state,reason:id,executor:model==="qwen"?"buzha_local":"buzha_codex",excludedExecutors:{},attempts:[{modelCalls:[{ok:true,model,provider:model==="qwen"?"local_openai":"chatgpt_subscription",at}]}]});
    f.tasks.set("new-task",task("new-task","qwen","2026-10-30T00:50:00Z"));
    f.tasks.set("older-task",task("older-task","gpt","2026-10-30T07:00:00Z","blocked"));
    const result=await f.service.status(f.owner);
    expect(result.actualModel).toBe("gpt");expect(result.reason).toBe("older-task");
    expect(result.modelObservation).toMatchObject({taskId:"older-task",at:"2026-10-30T07:00:00Z",active:false});
    f.tasks.set("active",{...task("active","qwen","2026-10-30T00:00:00Z","queued"),attempts:[]});
    const queued=await f.service.status(f.owner);expect(queued.actualModel).toBeNull();expect(queued.modelObservation).toBeNull();
  });
  it("shows a sent-message link from an authoritative independent observation, not a narrative file",async()=>{
    const f=await fixture();const url="https://mail.google.com/mail/u/0/#sent/ABCDEFGHIJKLMNOP";
    const task:any={id:"mail",chain:{rootTaskId:"mail"},state:"verified",attempts:[],result:{checks:[{ok:true,check:{type:"tool",tool:"browser_observe_url"},source:"SnarkBridge/MCP:browser_observe_url",content:JSON.stringify({url,independentReload:true})}]}};
    expect(f.service.view(task).links).toEqual([{url,label:"Подтверждение в рабочей почте",verified:true}]);
    task.result.checks[0].source="executor's narrative";expect(f.service.view(task).links).toEqual([]);
  });
  it("confirms storage only when the authoritative observed URL is actually in the linked assistant message",async()=>{
    const f=await fixture(),url="https://mail.google.com/mail/u/0/#sent/ABCDEFGHIJKLMNOP";
    f.tasks.set("mail",{id:"mail",agentId:"app:buzha",chain:{rootTaskId:"mail"},state:"blocked",attempts:[],result:{checks:[{ok:true,check:{type:"tool",tool:"browser_observe_url"},source:"SnarkBridge/MCP:browser_observe_url",content:JSON.stringify({url,independentReload:true})}]}});
    f.works.push({task_id:"mail",user_message_id:1,assistant_message_id:2});f.messages.push({id:1,role:"user",content:url},{id:2,role:"assistant",content:"Not saved yet"});
    expect((await f.service.conversation("mail",f.owner)).observedLinksSaved).toEqual([]);
    f.messages[1].content="Independently observed, not accepted: "+url;expect((await f.service.conversation("mail",f.owner)).observedLinksSaved).toHaveLength(1);
  });
  it("prepares an occurrence but dispatches nothing before both sides are confirmed",async()=>{const f=await fixture();const result=await f.service.scheduleTrigger(f.source,f.input);expect(result.accepted).toBe(false);expect(result.prepared).toBe(true);expect(f.calls()).toBe(0);await expect(f.service.acknowledgeScheduleSource(f.owner,{sourceClientId:f.source.id,proof:"",verifiedBothSides:true,noUnfinishedExternalEffects:true})).rejects.toThrow();});
  it("deduplicates the same verified occurrence across source and owner transports and blocks new occurrences on unknown effects",async()=>{
    const f=await fixture();
    // Owner attestation is simulated ONLY in this isolated fixture. Live source
    // ownership must remain unverified until the actual external side is checked.
    await f.service.acknowledgeScheduleSource(f.owner,{sourceClientId:f.source.id,proof:"Controlled owner attestation fixture; no real ChatGPT automation changed",verifiedBothSides:true,noUnfinishedExternalEffects:true});
    const first:any=await f.service.scheduleTrigger(f.source,f.input), duplicate:any=await f.service.scheduleTrigger(f.owner,{...f.input,scheduledFor:"2026-10-30T03:07:50+03:00"});
    expect(first.task.id).toBe(duplicate.task.id);expect(duplicate.deduplicated).toBe(true);expect(f.calls()).toBe(1);
    f.tasks.get(first.task.id).effects=[{state:"unknown"}];expect((await f.service.scheduleTrigger(f.source,f.input) as any).task.id).toBe(first.task.id);
    await expect(f.service.scheduleTrigger(f.source,{...f.input,scheduledFor:"2026-10-30T01:07:50Z"})).rejects.toThrow(/сверки/);expect(f.calls()).toBe(1);
  });
});
describe("30.11.2026: a trusted job's prompt never comes back as an ordinary Buzha task",()=>{
  const app={id:"app:buzha",kind:"app"} as any;
  it("tags trusted scheduled work independently of the title and leaves owner requests untagged", async () => {
    const f = await fixture();
    const inbox = { content: "Другой заголовок", requestKey: "buzha:inbound:gmail:fixture" };
    await f.service.submit(app, inbox);
    await f.service.submit(app, inbox);
    await f.service.submitTrusted(app, { content: "Проверка дня", requestKey: "partner-outreach:2026-11-30#2", quality: "high" },
      { tools: ["workspace_write"], contract: {} });
    await f.service.submit(f.owner, { content: "Обработай новое входящее", requestKey: "buzha:inbound:gmail:owner" });
    expect([...f.tasks.values()].map(t => t.scheduleJobId)).toEqual(["buzha.communications", "partner.outreach", null]);
    expect(f.calls()).toBe(3);
  });
  it("refuses a contract the queue would refuse before Buzha's memory records the prompt",async()=>{
    const f=await fixture();
    await expect(f.service.submitTrusted(app,{content:"Рассылка",requestKey:"partner-outreach:2026-11-30",quality:"high"},{tools:["workspace_write"],contract:{budget:{wallMinutes:720}}})).rejects.toThrow(/бюджет/);
    expect(f.works).toEqual([]);expect(f.calls()).toBe(0);
  });
  const rows=(f:any)=>{
    f.works.push({request_key:"partner-outreach:2026-11-30",user_message_id:219,payload:JSON.stringify({content:"Рассылка",quality:"high",requesterId:"app:buzha"})});
    f.works.push({request_key:"mail:42",user_message_id:220,payload:JSON.stringify({content:"Ответь клиенту",quality:"normal",requesterId:"app:buzha"})});
  };
  it("simple policy: the heartbeat resubmits nothing and shows what is unbound",async()=>{
    const f=await fixture();rows(f);
    await (f.service as any).poll();
    expect(f.calls()).toBe(0);expect(f.service.unbound).toEqual(["mail:42"]);
  });
  it("SNARK_SIMPLE=0: the old rescuer recovers an ordinary record, still never the mailing",async()=>{
    const f=await fixture();rows(f);process.env.SNARK_SIMPLE="0";
    try{await (f.service as any).poll();}finally{delete process.env.SNARK_SIMPLE;}
    expect(f.calls()).toBe(1);
    expect([...f.tasks.values()].map(t=>t.spec.goal)).toEqual(["Ответь клиенту"]);
    expect(f.works[0].task_id).toBeUndefined();
  });
});
