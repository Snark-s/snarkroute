import { describe, expect, it } from "vitest";
import { projectTasks } from "./WorkshopProjects";
import { projectPreset, projectPayload, detachProject, projectFilePath } from "./projectLinks";

const project = { id: "film", path: "D:\\Мастерская\\Кино", title: "Кино" };
const nested = { id: "vfx", path: project.path + "\\VFX", title: "Кино" };

describe("project handoff", () => {
  it("keeps the library ID across a reload and the text after unlinking", () => {
    const saved = JSON.parse(JSON.stringify({ text: "Сцена", ...projectPreset(project) }));
    expect(projectPayload(saved)).toEqual({ projectId: "film", workspace: project.path });
    const detached = detachProject(saved);
    expect(detached.text).toBe("Сцена");
    expect(projectPayload(detached)).toEqual({});
    expect(detached.project).toBeUndefined();
    expect(projectPayload({ workspace: project.path })).toEqual({ workspace: project.path });
  });
  it("does not confuse nested roots, stale explicit links or similarly named projects", () => {
    const matches = projectTasks(project, [
      { id: "legacy", title: "Кино", workdir: project.path + "\\out" },
      { id: "nested", title: "Кино", workdir: nested.path },
      { id: "wrong", title: "Кино", projectId: "vfx", workdir: project.path },
      { id: "bound", title: "Кино", projectId: "film", workdir: project.path },
    ], [project, nested]);
    expect(matches.map(task => task.id)).toEqual(["legacy", "bound"]);
  });
  it("formats only a relative project file for opening in Boojum", () => {
    expect(projectFilePath(project.path, "routes/cut.orp.json")).toBe(project.path + "\\routes\\cut.orp.json");
    for (const name of ["../x", "/abs", "a/../b", "D:/x", "\\\\outside", "a\nb"]) {
      expect(projectFilePath(project.path, name)).toBeUndefined();
    }
  });
});
