import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadRootEnv } from "../src/services/env-loader";
import { repoRoot } from "../src/server-paths";
loadRootEnv();
const folder = resolve(process.argv[2] ?? join(repoRoot, "research/mirage-tesseract-2026-11-09/integration-smoke"));
await mkdir(folder, { recursive: true });
const client = new Client({ name: "tesseract-smoke", version: "1" });
const url = new URL(process.argv[3] ?? "http://127.0.0.1:4317/mcp");
const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${process.env.SNARKROUTE_MCP_TOKEN ?? ""}` } } });
const results: unknown[] = [];
async function call(name: string, args: Record<string, unknown>) { const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 600000 }); if (result.isError)
    throw new Error(JSON.stringify(result)); const text = (result.content as any[]).find(c => c.type === "text"); const payload = JSON.parse(text.text); results.push({ tool: name, result: payload, imageBlocks: (result.content as any[]).filter(c => c.type === "image").length }); return payload; }
try {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map(t => t.name);
    for (const name of ["tesseract_status", "tesseract_project", "tesseract_render"])
        if (!names.includes(name))
            throw new Error(`Missing ${name}`);
    await call("agent_whoami", {});
    await call("tesseract_status", {});
    const project = join(folder, "workshop-smoke.tsrct");
    let created = await call("tesseract_project", { operation: "create", project });
    const inspected = await call("tesseract_project", { operation: "inspect", project });
    const doc = JSON.parse(await readFile(inspected.resultFile, "utf8"));
    doc.dimensions = { width: 320, height: 180 };
    doc.duration = 1;
    const file = join(folder, "canvas.json");
    await writeFile(file, JSON.stringify(doc));
    created = await call("tesseract_project", { operation: "commit", project, inputFile: file, expectedSha256: created.projectSha256 });
    // The real Scene3D action batch below is authored through the same native API as the research tests.
    const sceneFile = join(folder, "scene-actions.json");
    const actions = JSON.parse(await readFile(join(folder, "scene-template.json"), "utf8"));
    await writeFile(sceneFile, JSON.stringify(actions));
    created = await call("tesseract_project", { operation: "apply", project, inputFile: sceneFile, expectedSha256: created.projectSha256 });
    await call("tesseract_project", { operation: "check", project });
    await call("tesseract_render", { project, output: join(folder, "before.png"), samples: 4, time: .2 });
    // Use checkout/commit for a targeted edit so no unverified action spelling is needed.
    const revision = await call("tesseract_project", { operation: "checkout", project });
    const current = JSON.parse(await readFile(revision.resultFile, "utf8"));
    current.composition.layers[0].scene.items.find((i: any) => i.type === "Mesh3D").transform.position = [120, 0, 0];
    await writeFile(file, JSON.stringify(current));
    await call("tesseract_project", { operation: "commit", project, inputFile: file, expectedSha256: revision.projectSha256 });
    await call("tesseract_render", { project, output: join(folder, "after.png"), samples: 4, time: .2 });
    await call("tesseract_render", { project, output: join(folder, "smoke.mp4"), renderer: "raster", samples: 1, fps: 25, resolution: "720p", durationMs: 200 });
    await call("agent_capability_detail", { id: "tools:tesseract" });
    await writeFile(join(folder, "proof.json"), JSON.stringify({ ok: true, results }, null, 2));
    console.log(JSON.stringify({ ok: true, folder, calls: results.length }));
}
finally {
    await client.close();
}
