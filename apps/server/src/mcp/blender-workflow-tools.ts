import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerUnrealTools, UNREAL_INSTRUCTIONS } from "./unreal-tools";
import { BLENDER_WORKFLOW_IDS, blenderWorkflowsStatus, blenderWorkflowGuide, WORLD_BUILDING_IDS, worldBuildingStatus, worldBuildingGuide } from "../services/blender-workflows";

export const BLENDER_WORKFLOWS_INSTRUCTIONS = " Blender workflows: discover tools:blender-workflows, use blender_workflows_status and blender_workflow_guide for shared Blender-by-parts (multi-agent modelling) and Blender-to-web (GLB/Three.js export) instructions. Execute through existing workspace tools or agent_delegate_submit and obey resource admission; no automatic paid GPU rental or publishing. For procedural worlds and Unreal editor workflows call world_building_status and world_building_guide; source presence is not runtime readiness." + UNREAL_INSTRUCTIONS;

export function registerBlenderWorkflowTools(server: McpServer) {
  registerUnrealTools(server);
  server.registerTool("world_building_status", { description: "Find local procedural world-building references and Unreal plugin source; does not assert runtime readiness.", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: "text", text: JSON.stringify(worldBuildingStatus()) }] }));
  server.registerTool("world_building_guide", { description: "Read Workshop integration guidance for Magepunk, Unreal Agent Harness, UEAgent or official Unreal MCP. Use existing authorized execution and resource admission.", inputSchema: { reference: z.enum(WORLD_BUILDING_IDS) }, annotations: { readOnlyHint: true } }, async ({ reference }) => ({ content: [{ type: "text", text: JSON.stringify(worldBuildingGuide(reference)) }] }));
  server.registerTool("blender_workflows_status", {
    description: "Find both installed Blender workflow skills, their shared directories and web dependencies. Presence is not verified Blender execution.",
    inputSchema: {}, annotations: { readOnlyHint: true }
  }, async () => ({ content: [{ type: "text", text: JSON.stringify(blenderWorkflowsStatus()) }] }));
  server.registerTool("blender_workflow_guide", {
    description: "Read the installed Blender-by-parts or Blender-to-web workflow with Workshop policy and local script paths. Use existing authorized workspace tools or shared delegation to execute.",
    inputSchema: { workflow: z.enum(BLENDER_WORKFLOW_IDS) }, annotations: { readOnlyHint: true }
  }, async ({ workflow }) => {
    try { return { content: [{ type: "text", text: JSON.stringify(blenderWorkflowGuide(workflow)) }] }; }
    catch (error) { return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }; }
  });
}
