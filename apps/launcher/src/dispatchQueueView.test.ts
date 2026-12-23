import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QueueNote, RecommendationNote, type Recommendation } from "./AdvancedDispatch";
import { availabilityLabel, dispatchAbility, resolveChoice, type AdvancedExecutorView, type QuotaView } from "./advancedDispatchModel";

/**
 * D-28 clarification of 21.12.2026: what the owner actually sees next to «Запустить сейчас» and «В очередь» —
 * the deterministic recommendation with its reason and next candidate, and why a saved authorization still waits.
 */
const quota: QuotaView = { scope: "plan", state: "reported", windows: [], exhausted: false, resetsAt: null, source: "test", observedAt: null, note: "" };
const view = (id: string, patch: Partial<AdvancedExecutorView> = {}): AdvancedExecutorView => ({
  id, label: id.toUpperCase(), enabled: true, transport: "CLI", registered: true, connected: true, available: true,
  connection: { installed: true, authenticated: true }, busy: { activeRuns: 0, limit: 1, tasks: [] }, quota,
  models: [{ id: "m1", label: "M1", efforts: ["low", "high"], defaultEffort: "low", available: true }, { id: "m2", label: "M2", efforts: [], available: true }], ...patch
});
const advice: Recommendation = {
  taskKind: "code_edit", reason: "первый доступный по общему порядку исполнителей, подходит по маршруту. Квота взята из общего журнала.",
  recommended: { executor: "codex_cli", label: "Codex CLI", model: "gpt-5.6-luna", effort: "medium", available: true, reason: "подходит по маршруту" },
  nextCandidate: { executor: "claude_code", label: "Claude Code", model: "opus", available: false, reason: "квота исчерпана (5 часов)" },
  candidates: []
};
const markup = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element).replace(/<!-- -->/g, "");

describe("рекомендация в карточке передачи", () => {
  it("показывает исполнителя, модель, уровень усилия, причину и следующего кандидата", () => {
    const html = markup(createElement(RecommendationNote, { recommendation: advice, onApply: () => undefined }));
    expect(html).toContain("Рекомендую");
    expect(html).toContain("Codex CLI · gpt-5.6-luna · medium");
    expect(html).toContain("Квота взята из общего журнала");
    // The owner sees what happens if the first choice fails, with the exact reason.
    expect(html).toContain("Следующий кандидат: Claude Code · opus · квота исчерпана (5 часов)");
    expect(html).toContain("Выбрать рекомендацию");
  });

  it("не выдумывает готовность, когда никто не доступен, и не предлагает кнопку выбора", () => {
    const html = markup(createElement(RecommendationNote, { recommendation: { taskKind: "text", reason: "сейчас никого: ни один подходящий исполнитель не доступен.", candidates: [] }, onApply: () => undefined }));
    expect(html).toContain("сейчас никого");
    expect(html).not.toContain("Выбрать рекомендацию");
    expect(markup(createElement(RecommendationNote, { recommendation: undefined, onApply: () => undefined }))).toBe("");
  });

  it("кнопка «Выбрать рекомендацию» только подставляет поля, а ручной выбор остаётся главным", () => {
    const executors = [view("codex_cli"), view("claude_code")];
    const applied = resolveChoice({ executor: "claude_code", model: "m2", effort: undefined }, executors);
    expect(applied).toEqual({ executor: "claude_code", model: "m2", effort: undefined });
    // A later hand pick wins over the applied advice and keeps its own effort.
    expect(resolveChoice({ executor: "codex_cli", model: "m1", effort: "high" }, executors)).toEqual({ executor: "codex_cli", model: "m1", effort: "high" });
    // An advice that no longer matches the live list never silently becomes another model.
    expect(resolveChoice({ executor: "codex_cli", model: "gone", effort: "high" }, executors)).toEqual({ executor: "codex_cli", model: "m1", effort: "low" });
  });
});

describe("ожидание в очереди в карточке передачи", () => {
  it("называет позицию в порядке владельца, приоритет и точную причину ожидания", () => {
    const html = markup(createElement(QueueNote, { queue: { position: 2, total: 3, priority: 70, reason: "Рабочая папка занята задачей t-20261220-443c5930: два исполнителя не меняют одни файлы одновременно.", safeNow: false }, runWhen: null, dependencies: [] }));
    expect(html).toContain("Позиция в очереди: 2 из 3");
    expect(html).toContain("приоритет 70");
    expect(html).toContain("Рабочая папка занята задачей t-20261220-443c5930");
  });

  it("отдельно объясняет режим компьютера и зависимости, а без очереди не говорит ничего", () => {
    const html = markup(createElement(QueueNote, { queue: null, runWhen: "computer_free", dependencies: ["t-20261220-66a21d23"] }));
    expect(html).toContain("начнётся в режиме «Компьютер свободен»");
    expect(html).toContain("Зависимости: t-20261220-66a21d23 · старт после принятого результата.");
    expect(html).not.toContain("Позиция в очереди");
    expect(markup(createElement(QueueNote, { queue: null, runWhen: null, dependencies: [] }))).toBe("");
  });
});

describe("что можно нажать: «Запустить сейчас» и «В очередь»", () => {
  const model = { available: true };
  it("обычная готовность разрешает оба действия", () => {
    expect(dispatchAbility({ owner: true, executor: view("codex_cli"), model })).toEqual({ canSend: true, canQueue: true });
  });

  it("занятый исполнитель сохраняет прежний отказ немедленной отправки, но очередь принимает авторизацию", () => {
    const busy = view("codex_cli", { available: false, blocker: { kind: "busy", reason: "занят другой задачей" } });
    expect(dispatchAbility({ owner: true, executor: busy, model })).toEqual({ canSend: false, canQueue: true, reason: "занят другой задачей" });
    const quotaOut = view("codex_cli", { available: false, blocker: { kind: "quota", reason: "квота исчерпана (5 часов)" } });
    expect(dispatchAbility({ owner: true, executor: quotaOut, model })).toMatchObject({ canSend: false, canQueue: true });
  });

  it("отключённый исполнитель, отсутствующая передача и недоступная модель не дают даже поставить в очередь", () => {
    expect(dispatchAbility({ owner: true, executor: view("codex_cli", { enabled: false }), model })).toMatchObject({ canSend: false, canQueue: false });
    expect(dispatchAbility({ owner: true, executor: view("codex_cli", { blocker: { kind: "no_transport", reason: "нет способа передачи" } }), model })).toMatchObject({ canSend: false, canQueue: false });
    expect(dispatchAbility({ owner: true, executor: view("codex_cli"), model: { available: false, reason: "снята с обслуживания" } }))
      .toMatchObject({ canSend: false, canQueue: false, reason: "Модель недоступна: снята с обслуживания." });
  });

  it("не владелец, занятая панель, заблокированная задача и неподтверждённое разрешение закрывают обе кнопки", () => {
    expect(dispatchAbility({ owner: false, executor: view("codex_cli"), model })).toMatchObject({ canSend: false, canQueue: false });
    expect(dispatchAbility({ owner: true, busy: true, executor: view("codex_cli"), model })).toMatchObject({ canSend: false, canQueue: false });
    expect(dispatchAbility({ owner: true, blocked: "Неизвестный результат прошлой попытки: сначала сверка.", executor: view("codex_cli"), model }))
      .toMatchObject({ canSend: false, canQueue: false, reason: "Неизвестный результат прошлой попытки: сначала сверка." });
    expect(dispatchAbility({ owner: true, grantMissing: true, executor: view("freehand_cli"), model })).toMatchObject({ canSend: false, canQueue: false });
  });

  it("называет доступность одним словом: «Можно запустить», «Ожидает» или «Недоступно»", () => {
    expect(availabilityLabel(dispatchAbility({ owner: true, executor: view("codex_cli"), model }))).toBe("Можно запустить");
    const busy = view("codex_cli", { available: false, blocker: { kind: "busy", reason: "занят другой задачей" } });
    expect(availabilityLabel(dispatchAbility({ owner: true, executor: busy, model }))).toBe("Ожидает");
    expect(availabilityLabel(dispatchAbility({ owner: true, executor: view("codex_cli", { enabled: false }), model }))).toBe("Недоступно");
    expect(availabilityLabel(dispatchAbility({ owner: true, blocked: "Неизвестный результат прошлой попытки: сначала сверка.", executor: view("codex_cli"), model }))).toBe("Недоступно");
  });
});
