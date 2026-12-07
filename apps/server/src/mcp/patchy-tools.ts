import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { patchyInfo, patchyHelp, patchyProcess } from "../services/patchy-workshop";
export const PATCHY_INSTRUCTIONS = " Patchy is a local CPU image editor. Use patchy_info and patchy_process for isolated layered PSD creation, preview, and safe editing of copies. Stage input files explicitly in Y:/Приложения/Patchy-1.45/workspace; outputs are unique new files, never overwrite originals. No arbitrary scripts or attachment to the artist's open window through this shared MCP.";
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const size = z.number().int().min(1).max(4096);
const shape = z.object({ name: z.string().min(1).max(128), type: z.enum(["rectangle","ellipse"]), x: z.number().int().min(-8192).max(8192), y: z.number().int().min(-8192).max(8192), width: size, height: size, fill: color });
export function registerPatchyTools(server: McpServer) {
  server.registerTool("patchy_info", { description: "Live native Patchy MCP version and capabilities.", inputSchema: {}, annotations: { readOnlyHint:true } }, async () => await patchyInfo() as any);
  server.registerTool("patchy_help", { description: "Native Patchy documentation. The shared adapter does not execute arbitrary scripts.", inputSchema: { topic: z.enum(["workflow","api","guide","vector-art","edit-document","painting-guide"]).default("workflow") }, annotations: { readOnlyHint:true } }, async ({topic}) => await patchyHelp(topic) as any);
  server.registerTool("patchy_process", { description: "Create layered PSD with editable vector rectangles/ellipses and optional fill; or open a staged image/PSD by filename, inspect or add shapes, save to a new unique PSD and PNG preview. Source must be staged in Y:/Приложения/Patchy-1.45/workspace. No overwrite. Output includes native document state and image preview.", inputSchema: { source: z.string().max(180).optional(), width: size.default(512), height: size.default(512), background: color.optional(), shapes: z.array(shape).max(50).default([]), inspectOnly: z.boolean().optional() } }, async input => {
    try { return await patchyProcess(input) as any; } catch (error) { return { isError:true, content:[{type:"text",text:error instanceof Error?error.message:String(error)}] }; }
  });
}
