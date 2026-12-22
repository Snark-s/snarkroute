import { expect, it } from "vitest";
import snapshot from "./catalog-snapshot.json";
import { catalogCategories, catalogMatches, installLabel, runsHere, type CatalogEntry } from "./WorkshopToolsCatalog";

/** Every record of the working catalog on 22.12.2026, without the owner's data: what the rules must cope with. */
const entries = snapshot as CatalogEntry[];
const of = (id: string) => entries.find(entry => entry.id === id)!;
const found = (query: string) => entries.filter(entry => catalogMatches(entry, query)).map(entry => entry.id);

it("puts every real record of the catalog into a category, with no two records under one id", () => {
  expect(entries.length).toBeGreaterThan(65);
  expect(new Set(entries.map(entry => entry.id)).size).toBe(entries.length);
  expect(entries.filter(entry => !catalogCategories(entry).length).map(entry => entry.id)).toEqual([]);
});

it("files the real instruments where a person looks for them", () => {
  const expected: Record<string, string[]> = {
    "Изображения": ["models:image", "tools:patchy", "tools:images", "service:flux3", "service:qwen_edit", "service:stable_diffusion", "service:upscale"],
    "Видео": ["models:video", "tools:after_effects", "tools:anymove", "tools:tesseract", "service:h3", "service:tela", "service:upscale", "service:dance2music"],
    "3D": ["models:model", "tools:wvy", "tools:designos", "tools:cpp-3d-styles", "tools:blender-workflows", "tools:forma", "tools:snarksculpt", "tools:anymove", "tools:tesseract", "tools:cozyclay", "service:tesseract"],
    "Векторная графика": ["service:unlimited_svg", "tools:patchy"],
    "Музыка и звук": ["models:audio", "tools:yue2-studio", "service:yue2", "service:dance2music"],
    "Интерактив": ["tools:blender-workflows", "tools:snarkbrowser", "tools:cozyclay", "tools:dk-neuro"],
    "Программирование": ["executor:codex_cli", "executor:claude_code", "executor:opencode_cli", "executor:jabberwock"],
    "Исследования": ["tools:tech_radar", "executor:claude_code", "tools:designos"],
    "Организация": ["tools:acceptor", "tools:agent_ops", "tools:yandex-mail", "agent:secretary", "agent:tove", "tools:jabberwock"],
    "Системные инструменты": ["tools:local_runtime", "tools:agent_ops", "tools:models", "service:snarkbridge"],
  };
  for (const [category, ids] of Object.entries(expected)) for (const id of ids) expect([id, catalogCategories(of(id))]).toEqual([id, expect.arrayContaining([category])]);
  // A graphics card is not a video.
  for (const id of ["tools:yandex-mail", "tools:agent_ops", "service:bonsai", "tools:tech_radar"]) expect([id, catalogCategories(of(id))]).toEqual([id, expect.not.arrayContaining(["Видео"])]);
  expect(entries.filter(entry => catalogCategories(entry).length > 1).length).toBeGreaterThan(15);
});

it("finds real records by name and by purpose, and says nothing when there is no such ability", () => {
  expect(found("Tesseract").sort()).toEqual(["service:tesseract", "tools:tesseract"]);
  expect(found("patchy")).toContain("tools:patchy");
  expect(found("озвучить текст")).toContain("models:audio");
  expect(found("отредактировать фото")).toEqual(expect.arrayContaining(["models:image", "service:qwen_edit"]));
  expect(found("удалить фон")).toEqual([]);
  // The day such a model is registered, the same words find it: the ability comes from the model's name.
  expect(catalogMatches({ ...of("models:image"), purposes: [{ purpose: "удаление фона", models: ["BiRefNet Background Removal"] }] }, "убрать фон")).toBe(true);
});

it("tells the place of the work from its price, and states the installation and needs of every record", () => {
  expect(runsHere(of("service:qwen4"))).toBe(true);
  expect(runsHere(of("tools:after_effects"))).toBe(true);
  expect(runsHere(of("executor:claude_code"))).toBe(false);
  expect(runsHere(of("tools:snarkcompute"))).toBe(false);
  expect(installLabel(of("service:qwen4"))).toBe("Установлен");
  expect(installLabel(of("service:h3"))).toContain("Не проверялась");
  expect(installLabel(of("tools:snarkcompute"))).toBe("Установка не нужна");
  expect(entries.filter(entry => !entry.resources || !entry.place).map(entry => entry.id)).toEqual([]);
});
