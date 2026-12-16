import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerCppStyles } from "./cpp-styles-tools";
async function smoke(){
 const s=new McpServer({name:"styles",version:"1"});
 registerCppStyles(s);
 const c=new Client({name:"check",version:"1"});
 const [a,b]=InMemoryTransport.createLinkedPair();
 await s.connect(a); await c.connect(b);
 try {
  for (const [action,value] of [["find","rain neon"],["show","503"],["code","503"]]){
   const r=await c.callTool({name:"cpp_3d_styles",arguments:{action,value}});
   if(r.isError||!JSON.stringify(r.content).includes(action==="find"?"#":"Wet streets"))throw Error(JSON.stringify(r.content));
   console.log(action,"OK");
  }
 } finally {await c.close(); await s.close();}
}
smoke().catch(e=>{ console.error(e);process.exitCode=1; });
