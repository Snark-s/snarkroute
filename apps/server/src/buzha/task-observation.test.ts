import { describe, expect, it } from 'vitest';
import { BuzhaAgentService } from './service';

function fixture() {
  const root: any = { id:'root', agentId:'app:buzha', spec:{inputs:['requested-by:mcp:sender']}, chain:{rootTaskId:'root'}, attempts:[], state:'waiting_executor', reason:'Waiting', effects:[], createdAt:'2026-11-07T00:00:00Z' };
  const child: any = { ...root, id:'child', agentId:'executor:worker', spec:{}, chain:{rootTaskId:'root',parentTaskId:'root'}, state:'waiting_resources', reason:'GPU occupied', nextAttemptAt:'2026-11-08T15:00:00Z', attempts:[{stdout:'x'.repeat(5_000_000)}] };
  const tasks = new Map([['root',root],['child',child]]);
  const service = new BuzhaAgentService({ tasks:{get:(id:string)=>tasks.get(id), list:()=>[...tasks.values()], budgetUsage:()=>({activeMinutes:1}),chainBudget:()=>({tasksLeft:5})} as any,registry:{} as any });
  return {service,root,child,tasks,identity:{id:'mcp:sender',kind:'mcp'} as any};
}
describe('Buzha compact observation',()=>{
  it('lets the original sender observe a delegated child and wait reason without copying logs',()=>{
    const f=fixture();const result=f.service.observeTask('child',f.identity);
    expect(result.task).toMatchObject({id:'child',state:'waiting_resources',reason:'GPU occupied',nextAttemptAt:f.child.nextAttemptAt});
    expect(result.rootTaskId).toBe('root');expect(JSON.stringify(result).length).toBeLessThan(20000);
    expect(f.service.observeTask('root',f.identity).children.map(t=>t.id)).toEqual(['child']);
  });
  it('refuses other senders and orphaned or cyclic chains',()=>{
    const f=fixture();expect(()=>f.service.observeTask('child',{id:'mcp:stranger',kind:'mcp'} as any)).toThrow();
    f.child.chain.parentTaskId='missing';expect(()=>f.service.observeTask('child',f.identity)).toThrow();
    f.child.chain.parentTaskId='child';expect(()=>f.service.observeTask('child',f.identity)).toThrow();
  });
  it('reports unknown effects and does not resume or create any task',()=>{
    const f=fixture();f.child.state='unknown_outcome';f.child.effects=[{key:'send',state:'unknown'}];
    expect(f.service.observeTask('child',f.identity).task).toMatchObject({state:'unknown_outcome',effects:[{key:'send',state:'unknown'}]});
    expect(f.tasks.size).toBe(2);
  });
});
