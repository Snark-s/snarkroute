import { describe, expect, it } from "vitest";
import { commandIntent, mergePrompt, openTarget, toolSearchIntent } from "./commandIntent";
import { catalogMatches } from "./WorkshopToolsCatalog";
import { checkBatch, validLinks } from "./draftFiles";

describe("commands and draft materials", () => {
  it("keeps line breaks and makes replacing an existing prompt explicit", () => {
    expect(mergePrompt("Первая\nстрока", "Вторая", "append")).toBe("Первая\nстрока\n\nВторая");
    expect(mergePrompt("Первая", "Вторая", "replace")).toBe("Вторая");
    expect(() => mergePrompt("я".repeat(11999), "конец", "append")).toThrow();
  });
  it("recognizes a few precise commands without executing ordinary instructions", () => {
    expect(commandIntent("Продолжи вчерашнюю задачу!")).toBe("yesterday");
    expect(commandIntent("Покажи изменения Claude за сегодня")).toBe("claude");
    expect(commandIntent("Покажи, почему остановилась Фабрика")).toBe("factory");
    expect(commandIntent("Освободи память для Blender")).toBe("memory");
    expect(commandIntent("Поставь тяжёлую обработку на ночь")).toBe("night");
    expect(commandIntent("Объясни, почему остановилась Фабрика в рассказе")).toBeUndefined();
  });
  it("drops only a leading command verb from the search", () => {
    expect(openTarget("Открой Boojum")).toBe("Boojum"); expect(openTarget("перейди в раздел Система.")).toBe("Система"); expect(openTarget("Запусти приложение Живой холст")).toBe("Живой холст");
    for (const text of ["Открой", "Нарисуй маяк", "Не открывай Boojum"]) expect(openTarget(text)).toBeUndefined();
    expect(commandIntent("Что требует внимания?")).toBe("attention"); expect(commandIntent("Что требует внимания в сценарии")).toBeUndefined();
  });
  it("finds capabilities by action in Russian and preserves the query", () => {
    expect(toolSearchIntent("Чем можно убрать фон?")).toBe("убрать фон");
    expect(toolSearchIntent("Подбери инструменты для озвучки текста")).toBe("озвучки текста");
    expect(catalogMatches({ title: "Voice", summary: "text to speech" } as never, "озвучки текста")).toBe(true);
    expect(catalogMatches({ title: "Voice", summary: "text to speech" } as never, "удалить фон")).toBe(false);
  });
  it("validates a whole folder before saving any entries", () => {
    const file = { name: "Пример/схема.png", size: 31 };
    expect(() => checkBatch([], [file])).not.toThrow();
    for (const name of [".git/a.txt","x/../x.txt","x.ps1","x/.env","x.svg","private.key"]) {
      expect(() => checkBatch([], [file,{ name, size: 10 }])).toThrow();
    }
    expect(() => checkBatch([file], [file])).toThrow();
    expect(() => checkBatch([], [{...file, size: 8 * 1024 * 1024 + 1}])).toThrow();
  });
  it("keeps links passive and rejects credentials and non-web protocols", () => {
    expect(validLinks("https://example.org/doc\n\nhttps://example.org/doc")).toEqual(["https://example.org/doc"]);
    for (const link of ["javascript:alert(1)", "file:///tmp/test", "https://user@example.org"]) {
      expect(() => validLinks(link)).toThrow();
    }
  });
});
