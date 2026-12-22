import {it,expect} from 'vitest';
import {guide} from './taskGuide';
import type {QueueTask} from './tasksModel';
const t: QueueTask={id:"t",title:"Test",agentId:"x",updatedAt:"",state:"paused",spec:{dispatch:"manual"},reason:""};
for(const [state,dispatch,kind] of [["paused","running","unknown"],["paused","scheduled","queue"],["paused","failed","bad"],["paused","finished","pause"],["running","sending","waiting"],["verified","finished","done"],["blocked","finished","ask"] ] as const)it(state+dispatch,()=>expect(guide({...t,state,handoff:{dispatches:[{state:dispatch}]}}).kind).toBe(kind));
it("auto",()=>expect(guide({...t,state:"running",spec:{dispatch:"auto"},attempts:[{startedAt:"2026-12-21"}],reviews:[{at:"2026-12-20",decision:"continue"}]}).label).toBe("Исправляется автоматически"));

it("does not offer a blocked dispatch or assume an old review is current",()=>{
  expect(guide({...t,needsProof:true}).kind).toBe("plan");
  expect(guide({...t,needsProof:true,attempts:[{}]}).kind).toBe("proof");
  expect(guide({...t,needsProof:false,reason:"independentEvidence пуст"}).kind).toBe("ready");
  expect(guide({...t,attempts:[{}],reason:"independentEvidence пуст"}).kind).toBe("proof");
  expect(guide({...t,state:"running",handoffStatus:{code:"running",label:"Выполняется"}}).kind).toBe("active");
});

import {boardMessage} from "./taskGuide";
it("keeps task guidance independent of secondary feeds",()=>{
 const data={complete:true,running:0,checking:0,unknown:0,queue:0,proof:4,plans:0,reviews:1,questions:1,ready:2,held:5};
 expect(boardMessage(data)).toContain("Без проверки на паузе · 4");
 expect(boardMessage({...data,running:1})).toContain("Выполняется задач · 1");
 expect(boardMessage({...data,complete:false})).toContain("не полностью");
 expect(boardMessage({...data,proof:0})).toContain("принять");
});

it("does not claim a launch is available without server evidence",()=>{
  expect(guide(t).kind).toBe("unstarted");
  expect(guide({...t,needsProof:true,attempts:[{}],result:{summary:"Windows error 1920",changedFiles:[]}}).kind).toBe("bad");
});
