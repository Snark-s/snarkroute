import {config} from "dotenv";
import {envPath} from "../src/server-paths";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
config({path:envPath});
const token=process.env.SNARKROUTE_MCP_TOKEN?.trim();
if(!token)throw Error("MCP unavailable");
const client=new Client({name:"chatgpt",version:"1"});
await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"),{requestInit:{headers:{Authorization:"Bearer "+token}}}));
async function call(name:string,args:Record<string,unknown>={}){
 const r=await client.callTool({name,arguments:args});
 const b=JSON.parse((r.content as Array<{text?:string}>)[0]?.text??"{}");
 if(r.isError)throw Error(JSON.stringify({code:b.code,error:b.error}));
 return b;
}
try{
 const workspace="Y:\\Процесс\\SnarkRoute";
 const target="docs/designs/snarkbrowser-actions-and-sessions.md";
 const goal="Довести до реализации принятое владельцем D-26: общий SnarkBrowser для всех агентов с черновиками, авторизованными сеансами и контролируемыми внешними действиями. Продолжить существующую спецификацию r2 в "+target+", предыдущая задача t-20261129-f832723e отменена. Не создавать второй браузер, отдельную таблицу полномочий, не использовать Profile 13. Сохранять SSRF-страж, бюджет ресурсов и защищённые категории. Действия с внешними последствиями требуют объявленного эффекта, резерва и сверки; никаких обходов защиты, реальных отправок, платежей, ввода паролей агентом или выдачи новых прав.";
 const common={workspace,isolation:"shared",executor:"auto",allowedExecutors:["codex_cli","claude_code"],priority:65,budget:{activeMinutes:90,subscriptionRuns:6,providerCost:0},constraints:["Не использовать платные API; если ресурсов нет, ждать штатного допуска.","Не менять чужие незакоммиченные файлы; проверять Git status и точечные изменения.","Не менять browser.work_policies, уровень доступа, флаги защиты или режим компьютера владельца. Не читать/выводить cookies, токены и пароли."]};
 const design={...common,title:"D-26 SnarkBrowser: завершить ревью существующей спецификации",goal:goal+"\nСначала независимое ревью существующего документа, затем исправление замечаний только в документе и goldfish-resolution.json. До схождения не менять код.",expectedResult:"Существующая спецификация D-26, принятая Goldfish после двух чистых раундов.",checks:[{type:"goldfish_review",mode:"design",target,context:["docs/decisions/REGISTRY.md","docs/snarkbrowser.md"],lenses:["requirements","design_critic","comprehension","implementation_readiness"],minFamilies:2}],criteria:[{id:"design",description:"Два чистых раунда ревью, без открытых blocker/major.",review:"machine",checkIndexes:[0]}],permissions:{fileWrite:true,shell:"none",network:false},requirements:{kind:"analysis",quality:"high"},retry:{maxAttempts:6,sameFailureLimit:3},idempotencyKey:"d26-resume-existing-design-20261206"};
 const preview=await call("agent_route_preview",design);
 console.log(JSON.stringify({routePreview:preview.candidates?.map((c:any)=>({executor:c.executorId,available:c.availability?.available,reason:c.reason}))}));
 const root=await call("agent_goal_create",{title:"D-26: интерактивный SnarkBrowser для всех агентов",description:goal,source:"chatgpt",priority:65});
 const goalId=root.id??root.goalId??root.goal?.id;
 if(!goalId)throw Error("Goal not confirmed");
 console.log(JSON.stringify({goalId}));
 const d=await call("agent_acceptor_inspect",{...design,goalId});
 console.log(JSON.stringify({design:d}));
 if(!d.taskId)throw Error("Design task not confirmed");
 const tests=[{type:"command",command:"corepack",args:["pnpm","--filter","@snarkroute/server","exec","vitest","run","src/services/snarkbrowser","src/mcp/snarkbrowser-tools.test.ts","--minWorkers=1","--maxWorkers=1"],timeoutMs:180000},{type:"command",command:"node",args:["scripts/passport-check.mjs"],timeoutMs:60000}];
 const implementation={...common,goalId,title:"D-26 SnarkBrowser: реализация действий и авторизованных сеансов",goal:goal+"\nРеализовать после приёмки дизайна. По этапам 1–3, с тестами на каждый этап. Сохранить чтение как по умолчанию. Подключить общий MCP и SnarkBridge только в рамках существующей политики. Плитка Мастерской: вход владельца в отдельном видимом окне, хранение DPAPI, метаданные, аварийная остановка. Документировать фактические возможности и обновить паспорт, каталог, CLAUDE.md. Тесты на отказ без прав, защищённые поля, GET/POST утечки черновика, отзыв полномочий, границы аккаунтов, повтор эффекта, сбой, SSRF. Проверка на локальных фикстурах, без реальных отправок. Не менять спецификацию после её приёмки. Включение записи только после тестов и независимого ревью, без ослабления политики; не перезапускать рабочие службы без штатного допуска. Если нужен ручной вход владельца или его разрешение, зарегистрировать точный внешний барьер.",expectedResult:"Проверенная реализация D-26 в существующем SnarkBrowser, доступная из общего каталога; тесты и ревью соответствия; только разрешённые операции.",after:[d.taskId],checks:[...tests,{type:"goldfish_review",mode:"conformance",target,approvedTask:d.taskId,lenses:["conformance"],minFamilies:2}],criteria:[{id:"tests",description:"Сфокусированные тесты браузера и паспорт проходят.",review:"machine",checkIndexes:[0,1]},{id:"conformance",description:"Независимое ревью реализации по принятой спецификации.",review:"machine",checkIndexes:[2]}],permissions:{fileWrite:true,shell:"tests",network:false},requirements:{kind:"code_edit",quality:"high"},retry:{maxAttempts:6,sameFailureLimit:3},idempotencyKey:"d26-resume-implementation-20261206"};
 const i=await call("agent_delegate_submit",implementation);
 console.log(JSON.stringify({implementation:i}));
}finally{await client.close();}
