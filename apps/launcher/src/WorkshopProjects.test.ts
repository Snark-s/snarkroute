import { describe, expect, it, vi } from "vitest";
import { saveProjectCover } from "./WorkshopProjects";
import type { WorkshopRequest } from "./WorkshopToolsCatalog";

describe("project cover", () => {
  it("sends only the registered image id to the selected project's library endpoint", async () => {
    const response = { projects: [{ id: "проект/папка", coverUrl: "/api/libraries/projects/project/cover?v=2" }] };
    const request = vi.fn().mockResolvedValue(response);

    await expect(saveProjectCover(request as WorkshopRequest, "проект/папка", "image-2")).resolves.toEqual(response);
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("/api/libraries/projects/" + encodeURIComponent("проект/папка") + "/cover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"imageId":"image-2"}',
    });
  });

  it("reports a library rejection to the caller", async () => {
    const error = new Error("Project image was not found.");
    const request = vi.fn().mockRejectedValue(error);

    await expect(saveProjectCover(request as WorkshopRequest, "project", "removed-image")).rejects.toThrow(error);
    expect(request).toHaveBeenCalledOnce();
  });
});
