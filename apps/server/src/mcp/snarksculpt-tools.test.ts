import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
vi.mock("../agent-ops",()=>({agentOpsInstance:()=>Promise.resolve({dispatcher:{acquire:async()=>({granted:true,lease:{id:"test-lease"}}),release:()=>undefined}})}));
import { registerSnarksculptTools } from "./snarksculpt-tools";
import { snarksculptStatus } from "../services/snarksculpt-workshop";
describe("SnarkSculpt MCP",()=>{
 it("registers five tools, validates stage inputs, returns status",async()=>{
  const [ct,st]=InMemoryTransport.createLinkedPair();const server=new McpServer({name:"sculpt-test",version:"1"});registerSnarksculptTools(server);
  const client=new Client({name:"test",version:"1"});await server.connect(st);await client.connect(ct);
  try{const tools=await client.listTools();expect(tools.tools.map(x=>x.name)).toEqual(expect.arrayContaining(["snarksculpt_status","snarksculpt_run","snarksculpt_inspect","snarksculpt_prepare_brush","snarksculpt_prepare_fit"]));
   const status=await client.callTool({name:"snarksculpt_status",arguments:{}});expect(JSON.stringify(status)).toContain("geometric_fallback");
   const bad=await client.callTool({name:"snarksculpt_prepare_brush",arguments:{strokes:[{kind:"grab",center:[0,0,0],radius:1,delta:[2,0,0]}]}});expect(bad.isError).toBe(true);
  }finally{await client.close();await server.close();}
 });
 // Runs the owner's Blender and writes to SnarkSculpt's workspace: only on purpose.
 it.skipIf(process.env.SNARKROUTE_TEST_ALLOW_LIVE !== "1" || !snarksculptStatus().installed)("stages actual strokes, runs Blender and returns image previews via MCP",async()=>{
  const [ct,st]=InMemoryTransport.createLinkedPair();const server=new McpServer({name:"sculpt-test",version:"1"});registerSnarksculptTools(server);
  const client=new Client({name:"test",version:"1"});await server.connect(st);await client.connect(ct);
  try{
   const prepared=await client.callTool({name:"snarksculpt_prepare_brush",arguments:{strokes:[{kind:"inflate",center:[0,-0.9,0.3],radius:0.55,strength:0.4,symmetry:true}]}});
   expect(prepared.isError).not.toBe(true);
   const p=JSON.parse((prepared.content as any[])[0].text);const result=await client.callTool({name:"snarksculpt_run",arguments:{mode:"plan",job:p.job}});
   expect(result.isError).not.toBe(true);const content=result.content as any[];expect(content.filter(x=>x.type==="image").length).toBe(4);
   const resultData=JSON.parse(content[0].text);expect(resultData.report.after.volume).toBeGreaterThan(resultData.report.before.volume);
   const second=await client.callTool({name:"snarksculpt_prepare_brush",arguments:{source:{job:p.job,revision:resultData.revision},strokes:[]}});
   expect(second.isError).not.toBe(true);
  }finally{await client.close();await server.close();}
 },60000);
});
