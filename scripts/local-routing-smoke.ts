import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { JabberwockMemoryService } from '../apps/server/src/jabberwock-memory/service';
import { SupervisorBridge, SnarkRouteSupervisorModelRouter } from '../apps/server/src/jabberwock-memory/supervisor-bridge';
import { BoundedVerifierRuntime } from '../apps/server/src/jabberwock-memory/bounded-verifier';
import { SnarkRouteAtomicAgentRuntime } from '../apps/server/src/jabberwock-memory/atomic-agent-runtime';
import { RouteRunner } from '../apps/server/src/jabberwock-memory/route-runner';
import { JabberwockExecutor } from '../apps/server/src/agent-ops/jabberwock-executor';
import { opsContext } from '../apps/server/src/agent-ops/context';
import { localServiceUrl } from '../apps/server/src/services/local-service-endpoints';
const root = resolve('.tmp', 'local-routing-live', new Date().toISOString().replaceAll(':','-'));
await mkdir(root,{recursive:true});
await writeFile(join(root,'calc.cjs'),'exports.add = (a, b) => a - b;\n');
await writeFile(join(root,'test.cjs'),"const assert=require('node:assert/strict');const {add}=require('./calc.cjs');assert.equal(add(2,3),5);assert.equal(add(-2,3),1);console.log('live local proof passed');\n");
await writeFile(join(root,'package.json'),JSON.stringify({private:true,scripts:{test:'node test.cjs'}}));
const memory = new JabberwockMemoryService(join(root,'memory.sqlite'));
const model = {provider:'local_openai',providerModelId:'qwen3:8b',displayName:'Qwen 3 8B',runtimeId:'ollama',contextTokens:8192};
let requests=0;
const headers={ 'Content-Type':'application/json', Authorization:`Bearer ${process.env.SNARKROUTE_MCP_TOKEN??''}`,'x-snarkroute-agent':'codex-mcp-client' };
const remote = { execute: async (input:any) => {
  requests++;console.log('model request',requests,input.phase);
  const response=await fetch(localServiceUrl('snarkroute','/api/routes/run'),{method:'POST',headers,signal:input.signal,body:JSON.stringify({route:{routeVersion:'0.1',route:{id:`local-proof-${randomUUID()}`,title:'Local agent tool proof',author:{name:'SnarkRoute live check'}},nodes:[{id:'answer',type:'ai.text',params:{model:'local_openai:qwen3:8b',providerModelId:'qwen3:8b',executionProvider:'local_openai',promptBase64:Buffer.from(input.contextPacket).toString('base64'),max_tokens:2048,temperature:0,response_format:{type:'json_object'},routingPolicy:{allowPaid:false,subscriptionModels:'exclude',localModels:'allow'}}}],edges:[]}})});
  const result:any=await response.json(),node=result.nodeResults?.answer;
  if(!response.ok||result.status!=='succeeded'||typeof node?.output?.text!=='string')throw new Error(JSON.stringify({status:response.status,error:result.error,nodeError:node?.error,details:node?.errorDetails}));
  return {response:node.output.text,routing:input.routing,metadata:{source:'live SnarkRoute HTTP Model Gateway',runId:result.runId}};
}};
const bridge=new SupervisorBridge(memory,{runtime:new SnarkRouteAtomicAgentRuntime(remote),verificationRuntime:new BoundedVerifierRuntime(remote),router:new SnarkRouteSupervisorModelRouter()});
const runner=new RouteRunner(memory,bridge);
const adapter=new JabberwockExecutor({runtime:()=>({memory,runner}),pickModel:async()=>model,pollMs:1000});
const id=`live-${randomUUID()}`,task:any={id,state:'running',spec:{goal:'Read calc.cjs and test.cjs with fs.read. Fix addition in calc.cjs using fs.patch: add must return a + b. Run shell.exec with script test. Do not edit test.cjs or package.json. Report observed test result.',permissions:{fileWrite:true,shell:'tests',network:false},checks:[{type:'tool_used',tool:'fs.read'},{type:'tool_used',tool:'fs.patch'},{type:'tool_used',tool:'shell.exec'}]},attempts:[{n:1,executor:'jabberwock',startedAt:new Date().toISOString(),toolCalls:[],modelCalls:[]}]};
const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),6*60_000);
try {
 const result=await opsContext.run({origin:'agent',agentId:'mcp:codex-mcp-client',taskId:id},()=>adapter.run({task,workdir:root,prompt:task.spec.goal,brief:'Only this workspace. No network or paid model calls.',env:{},signal:controller.signal,timeoutMs:6*60_000,maxTurns:12,log:console.log,onPid:()=>{},checkpoint:async state=>{task.executorState={jabberwock:state};await writeFile(join(root,'checkpoint.json'),JSON.stringify(state,null,2));},onToolCall:async call=>{task.attempts[0].toolCalls.push(call);console.log('tool receipt',call.tool,call.ok);},onModelCall:async call=>{task.attempts[0].modelCalls.push(call);}}));
 const code=await readFile(join(root,'calc.cjs'),'utf8');
 let test='',testOK=false; try{test=execFileSync(process.execPath,['test.cjs'],{cwd:root,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});testOK=true;}catch(e:any){test=String(e.stderr).slice(0,1000);}
 const tools=task.attempts[0].toolCalls,passed=result.ok&&testOK&&code.includes('a + b')&&['fs.read','fs.patch','shell.exec'].every(name=>tools.some((t:any)=>t.tool===name&&t.ok));
 await writeFile(join(root,'proof.json'),JSON.stringify({passed,result,model,requests,tools,modelCalls:task.attempts[0].modelCalls,code,test,route:runner.get_route_state(task.executorState.jabberwock.routeId)},null,2));
 console.log(JSON.stringify({passed,root,result,requests,code,test,tools:tools.map((t:any)=>({tool:t.tool,ok:t.ok,result:t.result}))},null,2));
 if(!passed)process.exitCode=1;
} finally {clearTimeout(timeout);await runner.close();memory.close();}
