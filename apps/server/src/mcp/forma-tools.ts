import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formaStatus, formaGenerate } from "../services/forma-workshop";
export const FORMA_INSTRUCTIONS = " Forma is a local CPU procedural polyhedral modeler. Discover tools:forma, use forma_status and forma_generate for strict geometry, millimetre units, watertight STL/3MF/GLB/STEP/OBJ and PNG previews. Use Blender for artistic sculpting and animation. Shared Forma accepts only isolated WASM scripts; no host filesystem imports. Outputs are unique new files.";
export function registerFormaTools(server:McpServer){
  server.registerTool("forma_status",{description:"Local Forma install, formats and workspace. Forma-Pipe examples: units(\"mm\"); a = box(30,20,4) | cut(cyl(4,10)). See docs/forma.md.",inputSchema:{},annotations:{readOnlyHint:true}},async()=>({content:[{type:"text",text:JSON.stringify(formaStatus())}]}));
  server.registerTool("forma_generate",{description:"Build procedural mesh from Forma-Pipe, strict watertight checks, isolated CPU WASM, unique artifact and PNG preview. Use units(\"mm\") for printing. No filesystem imports.",inputSchema:{code:z.string().min(1).max(32000),format:z.enum(["glb","stl","3mf","step","obj"]).default("glb")}},async({code,format})=>{
    try{const {preview,...result}=await formaGenerate(code,format);return {content:[{type:"text",text:JSON.stringify(result)},{type:"image",data:preview,mimeType:"image/png"}]};}catch(e){return {isError:true,content:[{type:"text",text:e instanceof Error?e.message:String(e)}]};}
  });
}
