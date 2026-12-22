import { describe, expect, it } from "vitest";
import { failureCause, isOldTest, isTestTask, recurringFailures, taskProgress, workshopPerformanceReport } from "./executor-performance";
import { failureText } from "./failure-text";
import { noteSignal, toolWall } from "./tasks";
import { operationDiagnostics } from "../services/sentinel-operations";
import type { AgentTask, Attempt } from "./types";

// Texts are quoted from the Workshop's own failed tasks (156 of them, 22.12.2026).
const attempt = (patch: Partial<Attempt> = {}): Attempt => ({ n: 1, executor: "claude_code", startedAt: "2026-12-01T10:00:00.000Z", endedAt: "2026-12-01T10:05:00.000Z", outcome: "failed", ...patch }) as Attempt;
const failed = (patch: Partial<AgentTask>, ...attempts: Attempt[]): AgentTask => ({ id: patch.id ?? "t-20261201-00000001", spec: { goal: "x" }, title: "x", state: "failed", reason: "", agentId: "app:tove", attempts,
  chain: { rootTaskId: "t", depth: 1, agents: [], fingerprints: [] }, fingerprint: "f", priority: 1, createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T10:05:00.000Z", finishedAt: "2026-12-01T10:05:00.000Z", excludedExecutors: {}, lockKeys: [], ...patch }) as AgentTask;
const cause = (error: string, failureClass: Attempt["failureClass"] = "process") => failureCause(failed({}, attempt({ error, failureClass })));

describe("why a task failed", () => {
  it.each([
    ["Маршрут Jabberwock route_1 остановился: Bounded read-only verification returned unknown or exceeded its budget; acceptance was not established.. Продолжить можно в Jabberwock (continue_route).", "verification"],
    ["Codex завершился с ошибкой (код 1). Selected model is at capacity. Please try a different model.", "service_unavailable"],
    ["Model is not available through OpenRouter. No credits were charged.", "service_unavailable"],
    ["connect ECONNREFUSED 127.0.0.1:11434", "service_unavailable"],
    ["The operation was aborted due to timeout", "timeout"],
    ["Fastify has already been closed and cannot be reopened", "infrastructure"],
    ["ENOSPC: no space left on device, write", "infrastructure"],
    ["EACCES: permission denied, open 'task.json'", "infrastructure"],
    ["EIO: i/o error, read", "infrastructure"],
    ["WORKSPACE_NOT_FOUND: Рабочая папка не найдена", "input"],
    ["BAD_SPEC: Нужна цель поручения (goal).", "input"],
    ["INVALID_INPUT: prompt", "input"],
    ["CUDA out of memory. Tried to allocate 2.00 GiB", "resources"],
    ["не хватает VRAM: нужно 9316 МБ", "resources"],
    ["Claude Code завершился с ошибкой (код 1).", "turn_limit"],
    ["Claude Code завершился с ошибкой (код 1). spawn failed", "executor"],
  ])("%s", (error, expected) => { expect(cause(error)).toBe(expected); });

  it("reads the recorded class first and the text only where the class says nothing", () => {
    expect(cause("Истёк лимит: ENOSPC упомянут в тексте", "timeout")).toBe("timeout");
    expect(cause("нет сети", "network")).toBe("infrastructure");
    expect(cause("модель пропала", "model_unavailable")).toBe("service_unavailable");
    expect(cause("Браузерный транспорт не подтвердил browser_click: operation_refused_or_unknown.", "verification")).toBe("infrastructure");
    expect(failureCause(failed({}, attempt({ resourceWait: true, outcome: "unknown" })))).toBe("resources");
  });

  it("tells a refused route and an unmet earlier stage from a task nobody tried", () => {
    expect(failureCause(failed({ reason: "Ни один исполнитель не может взять задачу: её политика или вид работы исключают всех (…)" }))).toBe("routing");
    expect(failureCause(failed({ reason: "Это работа агента, а не владельца: умные модели по подписке — только для работы владельца." }, attempt({ failureClass: "process", error: "Cancelled a request for input" })))).toBe("routing");
    expect(failureCause(failed({ reason: "Исчерпаны все способы (1) без принятого результата: Предыдущий этап t-20261110-1b067db1 не принят; этот этап без него не выполняется." }))).toBe("dependency");
    expect(failureCause(failed({ reason: "Инструмент browser_sessions 2 попытки подряд вернул один и тот же отказ и ни разу не сработал" }, attempt({ outcome: "succeeded" })))).toBe("infrastructure");
    expect(failureCause(failed({ reason: "Отмечено как ошибка (owner)." }))).toBe("no_attempt");
  });

  it("keeps test runs out of the owner's numbers and finds the old ones", () => {
    const now = Date.parse("2026-12-22T12:00:00Z");
    const proof = failed({ id: "proof", spec: { goal: "x", idempotencyKey: "local-workspace-proof:90cc38bc" } }, attempt()), client = failed({ id: "client", agentId: "mcp:golden-button-http-test" });
    const real = failed({ id: "real", spec: { goal: "x", idempotencyKey: "tove:act_1" } }, attempt());
    expect([proof, client, real].map(isTestTask)).toEqual([true, true, false]);
    expect(isOldTest(proof, now)).toBe(true);
    expect(isOldTest({ ...proof, finishedAt: "2026-12-20T10:00:00Z" }, now)).toBe(false);
    expect(isOldTest({ ...proof, archivedAt: "2026-12-21T10:00:00Z" }, now)).toBe(false);
    expect(isOldTest({ ...proof, state: "paused" }, now)).toBe(false);
    const report = workshopPerformanceReport([proof, client, real], { period: "month", now });
    expect(report).toMatchObject({ testTasks: 2, oldTests: 2, overall: { tasks: 1 }, failureHistory: { testFailures: 2 } });
  });
});

describe("failures that repeat across tasks", () => {
  it("joins one error with different ids, dates and numbers", () => {
    const text = (id: string, at: string) => failureText(`Маршрут Jabberwock route_${id} остановился ${at} после 3 попыток в t-20261118-${id.slice(0, 8)}`);
    expect(text("f39b5b9d-18e3-4c62-a6be-b7b15e462531", "2026-12-01T10:00:00.123Z")).toBe(text("b33120e3-cef2-4f69-a5a0-7cb9821c3afb", "2026-11-18T23:59:59.001Z"));
    expect(failureText("нет файла answer.md")).not.toBe(failureText("нет файла plan.json"));
  });

  it("reports a defect seen in several tasks, not one stubborn task or a test", () => {
    const error = "Free usage limit reached";
    const rows = recurringFailures([
      failed({ id: "a" }, attempt({ error, failureClass: "quota_exhausted" }), attempt({ n: 2, error, failureClass: "quota_exhausted", endedAt: "2026-12-05T10:00:00.000Z" })),
      failed({ id: "b", state: "verified" }, attempt({ error, failureClass: "quota_exhausted" })),
      failed({ id: "c" }, attempt({ error: "own trouble" }), attempt({ n: 2, error: "own trouble" }), attempt({ n: 3, error: "own trouble" })),
      failed({ id: "d", spec: { goal: "x", idempotencyKey: "smoke-1" } }, attempt({ error })),
    ]);
    expect(rows).toEqual([{ cause: "quota", sample: error, attempts: 3, tasks: 2, firstAt: "2026-12-01T10:05:00.000Z", lastAt: "2026-12-05T10:00:00.000Z" }]);
  });

  it("sees the same tool refusal behind changing ids", () => {
    const call = (n: number, id: string) => attempt({ n, toolCalls: [{ id: "c", attempt: n, at: "", tool: "sms_reply", arguments: {}, ok: false, result: { error: `Чат ${id} недоступен` } }] });
    expect(toolWall([call(1, "3f2a9c1b77de40aa"), call(2, "9be1c3d4e5f60718")])).toMatchObject({ tool: "sms_reply", attempts: 2 });
  });
});

describe("a live executor is not yet progress", () => {
  it("keeps the last signal, counts steps and file edits, and confirms nothing by itself", () => {
    const run = attempt({ outcome: undefined, endedAt: undefined });
    noteSignal(run, "[codex session] 01a1890a", "2026-12-01T10:00:10.000Z");
    noteSignal(run, "[claude Read] {\"file_path\":\"a.ts\"}", "2026-12-01T10:00:20.000Z");
    expect(run.lastSignal).toEqual({ at: "2026-12-01T10:00:20.000Z", text: "claude Read", steps: 2 });
    noteSignal(run, "[codex file_change] update a.ts", "2026-12-01T10:01:00.000Z");
    noteSignal(run, "[opencode edit] error Permission denied: edit", "2026-12-01T10:02:00.000Z");
    expect(run.lastSignal).toEqual({ at: "2026-12-01T10:02:00.000Z", text: "opencode edit", steps: 4, edits: 1, editedAt: "2026-12-01T10:01:00.000Z" });
    expect(taskProgress(failed({ state: "running", finishedAt: undefined }, run))).toBeUndefined();
  });

  it("does not call an hour of real editing a hang, and does call an hour of empty chatter one", () => {
    const now = Date.parse("2026-12-01T11:10:00Z"), look = (line: string) => {
      const run = attempt({ outcome: undefined, endedAt: undefined }); noteSignal(run, line, "2026-12-01T11:05:00.000Z");
      return operationDiagnostics({ tasks: [failed({ state: "running", finishedAt: undefined }, run)], incomplete: false, locks: [], jobs: [] }, now).queue;
    };
    expect(look("[claude Edit] {}")).toMatchObject({ state: "ok", stalled: 0 });
    expect(look("[claude Read] {}")).toMatchObject({ state: "warning", stalled: 1 });
  });
});
