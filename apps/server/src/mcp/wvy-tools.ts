import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { wvyStatus, wvyGenerate } from "../services/wvy-workshop";
export const WVY_INSTRUCTIONS = " WVY creates editable procedural Blender scenes on CPU. Use wvy_status and wvy_generate with concise English prompts; previousId edits a generated scene into a new file. No arbitrary geometry or scripts; upstream license is unspecified.";
export function registerWvyTools(server:McpServer) {
  server.registerTool("wvy_status",{description:"Check local WVY installation and workspace.",inputSchema:{},annotations:{readOnlyHint:true}},async()=>({content:[{type:"text",text:JSON.stringify(wvyStatus())}]}));
  server.registerTool("wvy_generate",{description:"Create or edit a procedural animated Blender scene using a concise English prompt. Returns new .blend and JSON paths, or a Blender knowledge answer. No overwrite; CPU only; upstream license unspecified.",inputSchema:{prompt:z.string().min(1).max(500),previousId:z.string().uuid().optional()}},async input=>{
    try{return {content:[{type:"text",text:JSON.stringify(await wvyGenerate(input))}]};}
    catch(e){return {isError:true,content:[{type:"text",text:e instanceof Error?e.message:String(e)}]};}
  });
}
