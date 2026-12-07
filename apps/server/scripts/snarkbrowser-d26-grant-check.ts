import { config } from "dotenv";
import { envPath } from "../src/server-paths";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createInterface } from "node:readline";

config({ path: envPath });
const token = process.env.SNARKROUTE_MCP_TOKEN?.trim();
if (!token) throw new Error("Configured SnarkRoute MCP credentials unavailable");
const client = new Client({ name: "chatgpt", version: "1" });
const taskId = "t-20261129-f832723e";
await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {requestInit:{headers:{Authorization:"Bearer "+token}}}));
async function call(name:string, args:Record<string,unknown>={}) {
  const r=await client.callTool({name,arguments:args});
  const body=JSON.parse((r.content as Array<{text?:string}>)[0]?.text??"{}");
  if(r.isError) throw new Error(String(body.code??"MCP_ERROR"));
  return body;
}
try {
  const who=await call("agent_whoami");
  console.log(JSON.stringify({identity:who.identity?.id}));
  const g=await call("owner_grant_request",{scopes:["tasks.control_any"],reason:"Проверить состояние существующей задачи D-26 SnarkBrowser "+taskId+" и, если она приостановлена, возобновить её штатным диспетчером. Без изменения прав браузера, платных вызовов или доступа к другим задачам.",ttlMinutes:60});
  if(!g.code||!g.grantToken)throw Error("Grant request incomplete");
  console.log(JSON.stringify({grantId:g.grantId,code:g.code,state:g.state,expiresAt:g.requestExpiresAt}));
  // No automatic action: the operator sends an explicit command after approving
  // in the Workshop. The capability token never leaves process memory.
  const rl=createInterface({input:process.stdin,terminal:false});
  for await(const line of rl) {
    if(line.trim()==="exit") break;
    if(line.trim()!=="status") continue;
    try {
      const status=await call("owner_grant_status",{grantToken:g.grantToken});
      const active=status.activeViaToken??status.active;
      if(!active){console.log(JSON.stringify({approved:false}));continue;}
      const task=await call("agent_delegate_status",{taskId,grantToken:g.grantToken});
      console.log(JSON.stringify({approved:true,taskId:task.id,title:task.title,state:task.state,reason:task.reason,nextStep:task.nextStep}));
    } catch(e){console.log(JSON.stringify({error:e instanceof Error?e.message:"MCP_ERROR"}));}
  }
}finally{await client.close();}
