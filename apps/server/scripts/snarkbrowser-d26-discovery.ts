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
 const who=await call("agent_whoami");
 console.log(JSON.stringify({identity:who.identity?.id,policy:who.identity?.policy}));
 const existing=await call("agent_delegate_list",{limit:100});
 console.log(JSON.stringify({relevant:existing.tasks?.filter((t:any)=>/snarkbrowser|D-26/i.test(t.title))}));
 const knowledge=await call("workshop_knowledge_search",{query:"D-26 SnarkBrowser действия сохранённые входы ревью",limit:5});
 console.log(JSON.stringify({knowledgeFound:Object.keys(knowledge)}));
 const c=await call("agent_capability_detail",{id:"tools:snarkbrowser"});
 console.log(JSON.stringify({capability:c.id,summary:c.summary}));
}finally{await client.close();}
