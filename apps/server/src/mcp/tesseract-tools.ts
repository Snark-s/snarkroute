import { readFile } from "node:fs/promises";
import sharp from "sharp";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { tesseractService, type TesseractService } from "../services/tesseract-local";
export const TESSERACT_TOOL_INSTRUCTIONS = " Tesseract is a local editable 3D scene/animation CLI, not a text-to-3D model. Read project-scoped skill paths from tesseract_status before creative authoring; global agent settings are unchanged. Use tesseract_status, tesseract_project(operation:schema/inspect), edit native JSON through existing filesystem tools, then apply/commit with expectedSha256. tesseract_render returns PNG preview or MP4 path; it uses the shared GPU dispatcher and project locks. Default no-denoise is offline; denoise:true downloads public OIDN weights. Executable expressions/plugins and Blender files are outside this declarative pilot; use self-contained GLB. Preserve .tsrct and packaged assets; choose a new output filename per revision. Long exports require a matching MCP request timeout; cancellation stops the owned CLI process. Never claim a completed render before inspecting the returned preview.";
const path = z.string().min(1).max(4096);
const out = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const fail = (e: unknown) => ({ ...out({ ok: false, error: e instanceof Error ? e.message : String(e) }), isError: true });
export function registerTesseractTools(server: McpServer, service: Pick<TesseractService, "status" | "project" | "render"> = tesseractService): void {
    server.registerTool("tesseract_status", { description: "Probe the pinned local Tesseract CLI, workspace and offline policy. Does not render or claim GPU availability.", inputSchema: {}, annotations: { readOnlyHint: true, openWorldHint: false } }, async () => { try {
        return out(await service.status());
    }
    catch (e) {
        return fail(e);
    } });
    server.registerTool("tesseract_project", {
        description: "Create/check/inspect/checkout a .tsrct, read its native action schema, or apply/commit JSON and import a local asset. JSON results are saved to resultFile for existing filesystem tools; projectSha256 is the revision required for mutations. apply/commit use inputFile JSON; import_asset uses inputFile and assetId. Paths must be inside the configured workspace and caller's policy. Declarative keyframes/geometry only. Existing projects are preserved; stale edits are rejected.",
        inputSchema: { operation: z.enum(["create", "inspect", "check", "schema", "checkout", "apply", "commit", "import_asset"]), project: path, inputFile: path.optional(), assetId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }
    }, async (input, extra) => { try {
        return out(await service.project(input, extra.signal));
    }
    catch (e) {
        return fail(e);
    } });
    server.registerTool("tesseract_render", {
        description: "Render a saved .tsrct into a new PNG or MP4, retaining project/resources. Uses shared SnarkRoute GPU admission/lease and project lock; native project check then independent PNG decode or ffprobe. PNG uses project dimensions (up to 4K); MP4 resolution is output short side. Default32samples/no-denoise works offline. denoise:true downloads public weights. Synchronous: set client timeout for long exports; cancellation kills only this operation's CLI. Returns measured time, provenance, warnings and PNG image preview. Provider cost0.",
        inputSchema: { project: path, output: path, renderer: z.enum(["raster", "path-tracer"]).optional(), samples: z.number().int().min(1).max(2048).optional(), time: z.number().min(0).max(86400).optional(), denoise: z.boolean().optional(), fps: z.number().int().min(1).max(60).optional(), resolution: z.enum(["720p", "1080p", "4k"]).optional(), maxBounces: z.number().int().min(1).max(64).optional(), transmissionBounces: z.number().int().min(0).max(64).optional(), indirectSpecularBlur: z.number().min(0).max(4).optional(), durationMs: z.number().int().min(1).max(600000).optional(), startMs: z.number().int().min(0).max(86400000).optional() }
    }, async (input, extra) => {
        try {
            const result = await service.render(input, extra.signal);
            if (input.output.toLowerCase().endsWith(".png")) {
                const buffer = await sharp(await readFile(result.output)).resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
                return { content: [...out(result).content, { type: "image" as const, mimeType: "image/jpeg", data: buffer.toString("base64") }] };
            }
            return out(result);
        }
        catch (e) {
            return fail(e);
        }
    });
}
