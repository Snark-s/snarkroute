import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AnalysisModelPanel, FeedsPanel, Fold, ProjectPreview, QueuePanel, TechRadar, queueOrder } from "./TechRadar";
import type { Job } from "../../../../server/src/services/tech-radar/types";

describe("Tech Radar collapsible blocks", () => {
  it("renders every big block of the start screen as a foldable block, open by default", () => {
    const markup = renderToStaticMarkup(createElement(TechRadar, { apiBase: "http://127.0.0.1:4317" }));
    for (const title of ["Ссылки", "Очередь исследований", "Каталог проектов"]) expect(markup).toMatch(new RegExp(`<details class="trFold" open=""><summary class="trFoldTitle"><h2>${title}</h2></summary>`));
  });
  it("can start folded", () => {
    const markup = renderToStaticMarkup(createElement(Fold, { id: "t", title: "Блок", defaultOpen: false, children: "текст" }));
    expect(markup).toContain('<details class="trFold"><summary'); expect(markup).toContain("<h2>Блок</h2>");
  });
});

describe("Tech Radar initial screen", () => {
  it("renders a Russian intake and catalog while no project or detail is selected", () => {
    const markup = renderToStaticMarkup(createElement(TechRadar, { apiBase: "http://127.0.0.1:4317" }));
    expect(markup).toContain("Технорадар"); expect(markup).toContain("Исследовать"); expect(markup).toContain("Карта возможностей"); expect(markup).toContain("Очередь исследований"); expect(markup).toContain("Каталог проектов");
    expect(markup).toContain("Ссылки"); expect(markup).toContain("Белый Кролик");
  });
  it("lists live models of both subscriptions and shows the current choice", () => {
    const markup = renderToStaticMarkup(createElement(AnalysisModelPanel, { busy: false, onSave: () => undefined, view: {
      choice: { provider: "codex-subscription", model: "gpt-5.6-luna", effort: "high", updatedAt: "2026-12-09T18:00:00Z" },
      options: { "codex-subscription": { models: [{ id: "default", label: "По умолчанию Codex CLI", efforts: ["low", "high"], available: true, resolvedModel: "gpt-5.6-luna" }, { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", efforts: ["low", "high"], available: true }] },
        "claude-subscription": { models: [{ id: "sonnet", label: "Sonnet", efforts: ["low"], available: false, reason: "квота" }] }, "gemini-free": { models: [] } }
    } }));
    expect(markup).toContain("Сейчас: Codex (подписка ChatGPT) · GPT-5.6 Luna · high"); expect(markup).toContain("По умолчанию Codex CLI (gpt-5.6-luna)"); expect(markup).toContain("Sonnet — недоступна: квота");
  });
  it("shows Telegram sources, an overflow warning and White Rabbit's picks", () => {
    const markup = renderToStaticMarkup(createElement(FeedsPanel, { feeds: {
      telegram: [{ id: "tg_comments_aironically", handle: "Aironically", kind: "comments", title: "Нейронично", enabled: true, intervalMinutes: 360, lastCheckedAt: "2026-12-09T12:00:00Z", lastError: null, overflow: { at: "2026-12-09T12:00:00Z", posts: [782] }, stats: { messages: 4, github: 1, other: 2 } }],
      rabbit: { pending: 2, lastAt: "2026-12-09T12:01:00Z", ok: true, model: "gpt", messages: 4, opportunities: 1, tools: 1, findings: [{ url: "https://github.com/a/b", name: "b", verdict: "research", why: "локальная модель", source_url: "https://t.me/Aironically/782?comment=1", at: "2026-12-09T12:01:00Z", researched: true }] }
    } }));
    expect(markup).toContain("Комментарии «Нейронично»"); expect(markup).toContain("раз в 6 ч"); expect(markup).toContain("больше 100 комментариев под постом 782");
    expect(markup).toContain("ждут разбора 2"); expect(markup).toContain("опенколлов 1"); expect(markup).toContain("на исследовании"); expect(markup).toContain("локальная модель");
  });
});


describe("Research queue order", () => {
  const job = (id: string, extra: Partial<Job> = {}): Job => ({ id, projectId: `p-${id}`, status: "queued", createdAt: `2026-12-2${id}T10:00:00Z`, updatedAt: `2026-12-2${id}T10:00:00Z`, ...extra });
  it("puts prioritized research first and keeps arrival order for the rest", () => {
    const order = queueOrder([job("1"), job("2", { priority: 5, priorityNote: "Экономия токенов" }), job("3", { priority: 9 })]);
    expect(order.map(item => item.id)).toEqual(["3", "2", "1"]);
  });
  it("never moves finished research above waiting research", () => {
    const order = queueOrder([job("1", { status: "completed" }), job("2"), job("3", { status: "failed" })]);
    expect(order[0].id).toBe("2");
  });
  it("numbers the waiting research in the queue block and shows why it was moved", () => {
    const catalog = {
      projects: [{ id: "p-1", name: "Первый" }, { id: "p-2", name: "Второй" }, { id: "p-3", name: "Третий" }],
      jobs: [job("1"), job("2", { priority: 5, priorityNote: "Экономия токенов" }), job("3", { priority: 9, priorityNote: "Экономия токенов" })],
      inventory: [], capabilities: []
    };
    const markup = renderToStaticMarkup(createElement(QueuePanel, { catalog: catalog as never, onSelect: () => undefined }));
    expect(markup).toContain("Очередь исследований");
    expect(markup.indexOf("1. Третий")).toBeGreaterThan(-1);
    expect(markup.indexOf("2. Второй")).toBeGreaterThan(markup.indexOf("1. Третий"));
    expect(markup.indexOf("3. Первый")).toBeGreaterThan(markup.indexOf("2. Второй"));
    expect(markup).toContain("Порядок: Экономия токенов");
  });
});

describe("Preliminary project card", () => {
  it("shows durable Russian intake assessment, source and waiting reason before analysis", () => {
    const markup = renderToStaticMarkup(createElement(ProjectPreview, {
      project: { mentions: [{ source: "telegram:example", at: "2026-12-19T10:00:00Z", note: "Белый Кролик: Язык для проверки памяти. · https://t.me/example/42" }] },
      job: { id: "j", projectId: "p", status: "queued", createdAt: "2026-12-19T10:00:00Z", updatedAt: "2026-12-19T10:00:00Z", waiting: { reason: "Лимит подписки", until: "2026-12-20T10:00:00Z" } }
    }));
    expect(markup).toContain("Язык для проверки памяти.");
    expect(markup).toContain("https://t.me/example/42");
    expect(markup).toContain("Лимит подписки");
    expect(markup).toContain("не итог исследования");
  });
  it("does not invent a summary for an empty record", () => {
    expect(renderToStaticMarkup(createElement(ProjectPreview, { project: {} }))).toContain("Пока нет содержательного описания");
  });
});
