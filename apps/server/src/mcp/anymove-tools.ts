import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { anymoveStatus, anymoveSolve, anymoveApply, anymoveBuildRig, anymovePrepareReference, anymoveCapture, anymoveTrain } from "../services/anymove-workshop";
export const ANYMOVE_INSTRUCTIONS = " AnyMove (tools:anymove): native Windows Blender/Python pipeline. Import/rig from model.glb + rig.json, render reference and dataset, train reader only with explicit GPU admission, capture via mocap.detect, solve/apply/export GLB, overlay and metrics. New video generation must use the existing Model Gateway only; never call fal directly or claim an unverified provider.";
export function registerAnymoveTools(server: McpServer) {
  server.registerTool("anymove_status", { description: "AnyMove installation, Python/Blender readiness, per-creature pipeline state (mesh, rig, reader) and bundled example clips.", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: "text", text: JSON.stringify(await anymoveStatus()) }] }));
  server.registerTool("anymove_build_rig", { description: "Build an armature and skin for assets/<creature>/model.glb from its rig.json: Blender CPU, no network, no GPU. Writes prep/static.blend and rigged/{rigged.blend,rig_info.json}.", inputSchema: { creature: z.string().min(1).max(32) } }, async ({ creature }) => {
    try { return { content: [{ type: "text", text: JSON.stringify(await anymoveBuildRig({ creature })) }] }; }
    catch (e) { return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] }; }
  });
  server.registerTool("anymove_reference", { description: "Render the prepared two-view reference PNG with Blender.", inputSchema: { creature: z.string().min(1).max(32) } }, async (input) => { try { return { content: [{ type: "text", text: JSON.stringify(await anymovePrepareReference(input)) }] }; } catch (e) { return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] }; } });
  server.registerTool("anymove_train", { description: "Render a bounded dataset and train reader, requiring the shared GPU admission/lease.", inputSchema: { creature: z.string().min(1).max(32), samples: z.number().int().min(8).max(2048).optional(), epochs: z.number().int().min(1).max(50).optional(), batch: z.number().int().min(1).max(8).optional() } }, async (input) => { try { return { content: [{ type: "text", text: JSON.stringify(await anymoveTrain(input)) }] }; } catch (e) { return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] }; } });
  server.registerTool("anymove_capture", { description: "Read a two-view video with the trained reader; input paths must be absolute and inside AnyMove. Returns capture job, overlay and metrics.", inputSchema: { creature: z.string().min(1).max(32), video: z.string().min(1), reference: z.string().optional() } }, async (input) => { try { return { content: [{ type: "text", text: JSON.stringify(await anymoveCapture(input)) }] }; } catch (e) { return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] }; } });
  server.registerTool("anymove_solve", { description: "Fit a creature's rig to joints from a bundled example or a prior captureJob: CPU torch, no network, no GPU. Returns a job id for anymove_apply.", inputSchema: { creature: z.string().min(1).max(32), example: z.string().min(1).max(64).optional(), captureJob: z.string().min(1).max(80).optional() } }, async (input) => {
    try { return { content: [{ type: "text", text: JSON.stringify(await anymoveSolve(input)) }] }; }
    catch (e) { return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] }; }
  });
  server.registerTool("anymove_apply", { description: "Keyframe a rigged creature from a prior anymove_solve job and export an editable animation.glb via Blender. Needs the creature's rigged.blend (anymove_build_rig).", inputSchema: { creature: z.string().min(1).max(32), job: z.string().min(1).max(80) } }, async (input) => {
    try { return { content: [{ type: "text", text: JSON.stringify(await anymoveApply(input)) }] }; }
    catch (e) { return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] }; }
  });
}
