import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { preparedTaskSpec, resultFormats } from "../routes/advanced-dispatch";
import { contractFor } from "./acceptor";
import { formatFiles } from "./result-format";
import { commandTasks } from "./command-view";
import { normalizeSpec } from "./tasks";
import { SERVICE_PURPOSE } from "./catalog";
import type { AgentTask } from "./types";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XWZsAAAAASUVORK5CYII=", "base64");
describe("the format the owner asked for", () => {
  let root: string;
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "result-format-")); await mkdir(join(root, "work")); });
  afterAll(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const task = (changedFiles: string[]) => ({ workdir: join(root, "work"), attempts: [{ changedFiles: changedFiles.slice(0, 1) }, { changedFiles: changedFiles.slice(1) }] }) as unknown as AgentTask;

  it("reads known formats out of the owner's words and leaves other words to the reviewer", () => {
    expect(resultFormats("PNG или таблица XLSX")).toEqual(["png", "xlsx"]); expect(resultFormats("файл .mp4, 4K")).toEqual(["mp4"]);
    expect([resultFormats("красивая картинка"), resultFormats("pngs"), resultFormats(undefined)]).toEqual([[], [], []]);
  });
  it("believes the bytes of files the server saw changed, not a name and not a path outside", async () => {
    const put = (name: string, data: string | Buffer) => writeFile(join(root, "work", name), data);
    await put("кадр.png", PNG); await put("обман.png", "<html>"); await put("таблица.xlsx", Buffer.from("PK\x03\x04rest", "latin1")); await put("текст.md", "я".repeat(40_000)); await put("пусто.md", ""); await writeFile(join(root, "вне.png"), PNG);
    expect(await formatFiles(task(["кадр.png", "обман.png", "нет.png", "../вне.png", join(root, "вне.png"), "таблица.xlsx"]), ["png"])).toEqual({ good: ["кадр.png"], wrong: ["обман.png"] });
    expect(await formatFiles(task(["таблица.xlsx", "текст.md", "пусто.md"]), ["xlsx", "md"])).toEqual({ good: ["таблица.xlsx", "текст.md"], wrong: ["пусто.md"] });
  });
  it("becomes a machine condition beside the wishes, and keeps an order without a format as it was", () => {
    const spec = normalizeSpec(preparedTaskSpec({ title: "Кадр", prompt: "Нарисуй", doneCriteria: ["Синий маяк"], resultFormat: "PNG", review: "strong" }));
    expect(contractFor(spec).criteria).toEqual([{ id: "criterion-1", description: "Синий маяк", required: true, review: "model" }, { id: "format", description: "Файл результата в формате png", required: true, review: "machine", checkIndexes: [0] }]);
    expect(spec).toMatchObject({ dispatch: "manual", review: { forceStrong: true }, checks: [{ type: "result_format", extensions: ["png"] }] });
    const plain = preparedTaskSpec({ title: "Кадр", prompt: "Нарисуй", doneCriteria: ["Синий маяк"], resultFormat: "как получится" }); expect(plain.checks).toBeUndefined(); expect(plain.criteria).toBeUndefined(); expect(plain.review).toBeUndefined(); expect(plain.budget).toBeUndefined();
    expect(() => normalizeSpec({ ...plain, checks: [{ type: "result_format", extensions: ["../x"] }] })).toThrow();
    // The owner's money rule stays above any order.
    expect(() => normalizeSpec({ ...plain, budget: { providerCost: 1 } })).toThrow(/платные/);
  });
});
describe("palette over the whole queue", () => {
  const row = (id: string, title: string, extra: object = {}) => ({ id, title, state: "verified", updatedAt: "2026-12-01", spec: { goal: title }, attempts: [], ...extra }) as unknown as AgentTask;
  it("finds an old task by title, goal or number; titles come first, the archive is named", () => {
    const tasks = [row("t-1", "Свет", { spec: { goal: "Ёлка у маяка" }, updatedAt: "2026-12-20" }), row("t-2", "Елка", { archivedAt: "x" }), row("t-3", "Прочее")];
    expect(commandTasks(tasks, { scope: "search", q: "ёлка" }).tasks.map(item => [item.id, (item as { archived?: boolean }).archived])).toEqual([["t-2", true], ["t-1", undefined]]);
    expect(commandTasks(tasks, { scope: "search", q: "t-3" }).tasks.map(item => item.id)).toEqual(["t-3"]); expect(commandTasks(tasks, { scope: "search", q: "елка нет" }).total).toBe(0);
    expect(() => commandTasks(tasks, { scope: "search", q: "  " })).toThrow();
  });
  it("says in Russian what every local service is for", () => { for (const [id, text] of Object.entries(SERVICE_PURPOSE)) expect(text, id).toMatch(/[а-я]{4}/i); });
});
