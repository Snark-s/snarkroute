import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
