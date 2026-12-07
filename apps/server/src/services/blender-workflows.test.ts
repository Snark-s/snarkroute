import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BLENDER_WORKFLOW_IDS, blenderWorkflowGuide, blenderWorkflowsStatus } from "./blender-workflows";

describe("shared Blender workflows", () => {
  it("reports missing skills and rejects an unknown workflow", () => {
    const root = mkdtempSync(join(tmpdir(), "blender-workflow-"));
    try {
      expect(blenderWorkflowsStatus(root).installed).toBe(false);
      expect(blenderWorkflowsStatus(root).webDependenciesPresent).toBe(false);
      expect(() => blenderWorkflowGuide("../outside" as never, root)).toThrow("Unknown Blender workflow");
      expect(() => blenderWorkflowGuide("blender-to-web", root)).toThrow("not installed");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("reads only fixed installed guides, reports web dependencies, and includes Workshop restrictions", () => {
    const root = mkdtempSync(join(tmpdir(), "blender-workflow-"));
    try {
      for (const id of BLENDER_WORKFLOW_IDS) {
        const dir = join(root, "skills", id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), "guide " + id);
      }
      for (const name of ["@gltf-transform/core", "@gltf-transform/extensions", "@gltf-transform/functions", "meshoptimizer", "sharp"]) {
        const dir = join(root, "skills", "blender-to-web", "scripts", "node_modules", name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "package.json"), "{}");
      }
      expect(blenderWorkflowsStatus(root).installed).toBe(true);
      expect(blenderWorkflowsStatus(root).webDependenciesPresent).toBe(true);
      expect(blenderWorkflowGuide("blender-by-parts", root).content).toBe("guide blender-by-parts");
      expect(blenderWorkflowGuide("blender-to-web", root).workshopPolicy.join(" ")).toContain("agent_delegate_submit");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
