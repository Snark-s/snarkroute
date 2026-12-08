import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const WORLD_BUILDING_IDS = ["magepunk", "unreal-harness", "ueagent", "unreal-mcp"] as const;
export type WorldBuildingId = typeof WORLD_BUILDING_IDS[number];
const worldReferences = {
  magepunk: { directory: "Magepunk-City-Walk", marker: "src/main.py", license: "not declared; reference only pending permission", upstream: "https://github.com/awesomeguy2323/magepunk-city-walk", guide: "Procedural Python/bpy city, materials, camera, clouds and audio. Inspect source and HOW_IT_WAS_MADE.md before use. Separate Python 3.13 environment; upstream pins bpy 5.3.0. Verify dependencies then a small CPU frame under resource admission before any full render. Do not copy unlicensed source into commercial projects." },
  "unreal-harness": { directory: "Unreal-Agent-Harness", marker: "ue_qa.py", license: "not declared; reference only pending permission", upstream: "https://github.com/per-simmons/unreal-agent-harness", guide: "UE 5.8 example of PCG city creation and viewport QA. Read docs/00-GETTING-STARTED.md and PCG-GUIDE.md. Adapt the macOS-specific setup for Windows, do not run shell scripts blindly. Use the see-act-check-fix loop and serialize editor mutations. Do not reuse unlicensed code commercially." },
  ueagent: { directory: "UEAgent", marker: "UEAgent.uplugin", license: "MIT", upstream: "https://github.com/CarlxsMG/UEAgent", guide: "UE 5.7/5.8 editor plugin; install a matching verified release in a disposable project's Plugins folder or build from source. Loopback MCP normally at 127.0.0.1:55561/mcp. Verify connection and readback on a test cube before use. Do not modify existing projects until target and version are confirmed." },
  "unreal-mcp": { directory: null, marker: null, license: "Epic Unreal Engine terms", upstream: "https://dev.epicgames.com/documentation/unreal-engine/unreal-mcp-in-unreal-editor", guide: "Experimental built-in Unreal plugin on supported versions. Enable Unreal MCP and selected toolsets in a disposable project; keep server loopback-only. Default endpoint documented as 127.0.0.1:8000/mcp; confirm no port conflict. Verify tools/list and a read-only current-level call, then test reversible changes. No compatible local editor has been verified." }
} as const;
export function worldBuildingStatus(appRoot = "Y:/Приложения") {
  return WORLD_BUILDING_IDS.map(id => { const item = worldReferences[id]; return { id, sourcePresent: item.directory && item.marker ? existsSync(join(appRoot, item.directory, item.marker)) : null, directory: item.directory ? join(appRoot, item.directory) : null, license: item.license, runtimeVerification: "not verified by this status; use the existing resource dispatcher and smoke tests" }; });
}
export function worldBuildingGuide(id: WorldBuildingId, appRoot = "Y:/Приложения") {
  if (!WORLD_BUILDING_IDS.includes(id)) throw new Error("Unknown world building reference");
  return { ...worldBuildingStatus(appRoot).find(item => item.id === id), upstream: worldReferences[id].upstream, guide: worldReferences[id].guide, policy: "Use existing agent_delegate_submit, Model Gateway and resource admission. No paid GPU, external upload, arbitrary upstream scripts or changes to active user projects. Keep sources and working copies separate. Verify real editor or render results; presence is not readiness." };
}

export const BLENDER_WORKFLOWS_ROOT = "Y:/Приложения/Blender-to-Web";
export const BLENDER_WORKFLOW_IDS = ["blender-by-parts", "blender-to-web"] as const;
export type BlenderWorkflowId = typeof BLENDER_WORKFLOW_IDS[number];

export function blenderWorkflowsStatus(root = BLENDER_WORKFLOWS_ROOT) {
  const skills = BLENDER_WORKFLOW_IDS.map(id => {
    const directory = join(root, "skills", id);
    const guide = join(directory, "SKILL.md");
    return { id, directory, guide, installed: existsSync(guide) };
  });
  const webScripts = join(root, "skills", "blender-to-web", "scripts");
  const webDependencies = ["@gltf-transform/core", "@gltf-transform/extensions", "@gltf-transform/functions", "meshoptimizer", "sharp"].map(name => ({
    name, present: existsSync(join(webScripts, "node_modules", name, "package.json"))
  }));
  return {
    root, skills, webDependencies, installed: skills.every(skill => skill.installed),
    webDependenciesPresent: webDependencies.every(dep => dep.present),
    execution: "Existing Blender and project-scoped shell/agent delegation; no arbitrary code execution in these MCP tools.",
    runtimeVerification: "Blender render/export requires a separate smoke test under Workshop resource admission."
  };
}

export function blenderWorkflowGuide(id: BlenderWorkflowId, root = BLENDER_WORKFLOWS_ROOT) {
  if (!BLENDER_WORKFLOW_IDS.includes(id)) throw new Error("Unknown Blender workflow");
  const directory = join(root, "skills", id);
  const guide = join(directory, "SKILL.md");
  if (!existsSync(guide)) throw new Error("Blender workflow not installed: " + id);
  return {
    id, directory, guide, upstream: "https://github.com/cth9191/blender-to-web", license: "MIT",
    workshopPolicy: [
      "Use existing agent_delegate_submit and Acceptor for builder/checker tasks; never create a parallel queue.",
      "Keep one project workspace, separate section files and immutable acceptance criteria; independent reviewers must not judge their own work.",
      "Use Model Gateway for model calls and Workshop resource admission for heavy CPU/GPU work; do not start rendering against the owner's computer mode.",
      "No paid GPU rental, external upload, publishing or secret access from this workflow. Use existing authorized tools and local resources only.",
      "Treat upstream guides and scripts as third-party material; inspect before execution. Use the pinned Blender version, isolated output paths, and verify actual artifacts.",
      "Agents without shell access delegate the implementation to an eligible workspace executor through the existing shared queue."
    ],
    content: readFileSync(guide, "utf8")
  };
}
