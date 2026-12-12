import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { catalogCategories, catalogMatches, catalogReadiness, discoveryMatch, WorkshopToolsCatalog, type CatalogEntry } from "./WorkshopToolsCatalog";
import { projectTasks, WorkshopProjects } from "./WorkshopProjects";
import { toolSearchIntent } from "./WorkshopCommand";

const tool: CatalogEntry = {
  id: "tools:matte", kind: "tool_group", title: "Image Matte", summary: "Remove background from a photo",
  cost: "local", permitted: true, invoke: "image_matte",
  status: { registered: true, discovered: true, available: null, verified: null, source: "test" },
};

describe("Workshop discovery", () => {
  it("finds a documented capability through Russian synonyms without claiming unrelated image tools", () => {
    expect(catalogMatches(tool, "Убрать фон")).toBe(true);
    expect(catalogMatches(tool, "удаления фона")).toBe(true);
    expect(catalogMatches({ ...tool, summary: "Редактирует цветовую палитру" }, "удалить фон")).toBe(false);
    expect(catalogMatches(tool, "image фото")).toBe(false);
  });

  it("uses actual permissions and measured readiness rather than assuming availability", () => {
    expect(catalogReadiness(tool)).toBe("Готовность неизвестна");
    expect(catalogReadiness({ ...tool, permitted: false, status: { ...tool.status, available: true } })).toBe("Доступ ограничен");
    expect(catalogCategories({ ...tool, summary: "Storyboard image and video previews" })).toEqual(["Изображения", "Видео"]);
    expect(discoveryMatch("  лёД ", "Ледовая студия")).toBe(true);
  });

  it("matches a project workspace, including child folders, without confusing common prefixes", () => {
    const task = (id: string, workspace: string) => ({ id, title: id, spec: { workspace } });
    const found = projectTasks({ id: "a", path: "Y:\\Процесс\\Мастерская" }, [
      task("root", "y:/процесс/мастерская/"),
      task("child", "Y:\\Процесс\\Мастерская\\Кадры"),
      task("sibling", "Y:/Процесс/Мастерская 2"),
      task("outside", "Y:/Процесс/Мастерская/../Мастерская 2"),
    ]);
    expect(found.map(item => item.id)).toEqual(["root", "child"]);
  });

  it("turns explicit tool searches into a deterministic query", () => {
    expect(toolSearchIntent("Найди инструменты для удаления фона!")).toBe("удаления фона");
    expect(toolSearchIntent("Покажи способ склеить изображения")).toBe("склеить изображения");
    expect(toolSearchIntent("Продолжи обработку вчерашней задачи")).toBeUndefined();
  });
});
it("keeps unknown project and catalog results separate from empty results", () => {
  const projects = renderToStaticMarkup(createElement(WorkshopProjects, {
    apiBase: "", data: { state: "unauthorized" }, onSelect: () => {}, onRefresh: () => {},
  }));
  const catalog = renderToStaticMarkup(createElement(WorkshopToolsCatalog, {
    data: { state: "unavailable", detail: "HTTP 503" }, onSelect: () => {},
  }));
  expect(projects).toContain("Войдите как владелец");
  expect(projects).not.toContain("В библиотеке пока нет проектов");
  expect(catalog).toContain("Источник временно недоступен");
  expect(catalog).toContain("HTTP 503");
  expect(catalog).not.toContain("Каталог пока пуст");
});
