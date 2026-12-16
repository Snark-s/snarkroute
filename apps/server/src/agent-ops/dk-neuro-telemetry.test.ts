import { describe, expect, it } from "vitest";
import { projectTask, projectSnapshot, projectEvents } from "./dk-neuro-telemetry";
import type { AgentTask } from "./types";
const task = (id:string,state:string="running") => ({
  id,title:"Task "+id,state,agentId:"agent-a",executor:"codex",chain:{rootTaskId:"root",parentTaskId:"parent"},
  createdAt:"2026-12-12T00:00:00Z",updatedAt:"2026-12-12T01:00:00Z",
  spec:{prompt:"PRIVATE PROMPT"},workdir:"PRIVATE PATH",
  attempts:[{n:1,executor:"codex",startedAt:"2026-12-12T00:00:00Z",sessionId:"PRIVATE SESSION",
    modelCalls:[{at:"2026-12-12T00:01:00Z",model:"m",provider:"p",ok:true,tokens:0},{at:"2026-12-12T00:02:00Z",model:"m",provider:"p",ok:true}],
    toolCalls:[{at:"2026-12-12T00:03:00Z",tool:"read",ok:true,arguments:{secret:"PRIVATE ARG"},result:"PRIVATE RESULT"}]}]
} as unknown as AgentTask);
describe("DK NEURO ledger projection",()=>{
  it("preserves measured counts, missing values and lineage but excludes payloads",()=>{
    const p=projectTask(task("a"));
    expect(p.parentTaskId).toBe("parent");
    expect(p.attempts[0].calls.map(c=>c.tokens)).toEqual([0,null]);
    expect(p.attempts[0].tools).toEqual([{at:"2026-12-12T00:03:00Z",tool:"read",ok:true}]);
    expect(JSON.stringify(p)).not.toContain("PRIVATE");
    expect(projectEvents([{at:"2026-12-12T00:01:00Z",type:"start",message:"PRIVATE EVENT",data:{secret:"PRIVATE"}}])).toEqual([{at:"2026-12-12T00:01:00Z",type:"start"}]);
  });
  it("limits snapshots and prioritizes active work without sending attempt details",()=>{
    const p=projectSnapshot([...Array.from({length:121},(_,i)=>task("done"+i,"verified")),task("active")],"fixed");
    expect(p.tasks[0].id).toBe("active");expect(p.tasks).toHaveLength(120);expect(p.truncated).toBe(true);
    expect(p.tasks[0]).not.toHaveProperty("attempts");expect(p.at).toBe("fixed");
  });
});
