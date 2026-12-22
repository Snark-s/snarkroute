import { describe, expect, it } from "vitest";
import { taskTree } from "./task-tree";
import type { AgentTask } from "./types";

const at = (minute: number) => new Date(Date.parse("2026-12-22T10:00:00Z") + minute * 60_000).toISOString();
const make = (id: string, value: Partial<AgentTask> = {}): AgentTask => ({ id, title: "Т " + id, state: "verified", reason: "", agentId: "owner", spec: { goal: "x" }, chain: { rootTaskId: "root", depth: 1, agents: [], fingerprints: [] },
  fingerprint: "", priority: 50, createdAt: at(0), updatedAt: at(60), finishedAt: at(60), excludedExecutors: {}, attempts: [], lockKeys: [], ...value }) as AgentTask;
const child = (id: string, parentTaskId: string, value: Partial<AgentTask> = {}) => make(id, { chain: { rootTaskId: "root", parentTaskId, depth: 2, agents: [], fingerprints: [] }, ...value });
const context = (chain: AgentTask[], extra: object = {}) => ({ chain, canRead: () => true, usage: { waitingMinutes: 5, resourceWaitingMinutes: 2, pausedMinutes: 1 }, now: Date.parse(at(90)), ...extra });

describe("task tree", () => {
  it("puts actions and checks under their attempt and keeps what has no known attempt", () => {
    const task = make("root", { spec: { goal: "x", projectId: "p1", goalId: "g1" }, contract: { criteria: [{ id: "c1", description: "Файл готов", review: "machine" }] } as never,
      attempts: [{ n: 1, executor: "codex_cli", model: "m1", requestedModel: "m2", startedAt: at(1), endedAt: at(11), outcome: "failed", error: "сбой", changedFiles: ["a.ts"], modelCalls: [{ at: at(2), provider: "p", model: "m1", tier: "subscription", ok: true, tokens: 40 }], toolCalls: [{ tool: "shell", ok: true }, { tool: "shell", ok: false }] as never },
        { n: 2, executor: "claude_code", startedAt: at(20), endedAt: at(50), outcome: "succeeded" }],
      effects: [{ key: "mail", description: "Письмо", check: {} as never, state: "confirmed", attempt: 2, confirmedAt: at(40) }, { key: "old", description: "Без попытки", check: {} as never, state: "unknown" }],
      reviews: [{ id: "r1", at: at(12), attempt: 1, decision: "continue", reason: "нет файла", criteria: [{ criterionId: "c1", status: "missing", evidenceIds: [], reason: "нет" }] }, { id: "r2", at: at(55), attempt: 2, decision: "accept", reason: "готово", criteria: [{ criterionId: "c1", status: "confirmed", evidenceIds: [], reason: "есть" }], reviewer: { executor: "local", model: "q", level: "local" } }, { id: "r9", at: at(56), attempt: 9, decision: "accept", reason: "", criteria: [] }] as never,
      reviewRuns: [{ id: "x", executor: "local", level: "local", startedAt: at(51), endedAt: at(54) }], result: { summary: "итог", executor: "claude_code", changedFiles: ["a.ts"], checks: [], cost: {} as never } });
    const tree = taskTree(task, context([task], { goal: { id: "g1", title: "Цель", state: "active" }, projectTitle: "Проект",
      discussions: [{ key: "k", question: "Как?", taskId: "root", decided: true, messages: 0, updatedAt: at(1) }, { key: "z", question: "Чужое", taskId: "other", decided: true, messages: 1, updatedAt: at(1) }, { key: "e", question: "Пустое", taskId: "root", decided: false, messages: 0, updatedAt: at(1) }] }));
    expect(tree).toMatchObject({ project: { title: "Проект" }, goal: { title: "Цель" }, time: { totalMinutes: 60, workMinutes: 40, reviewMinutes: 3, waitingMinutes: 5, resourceMinutes: 2, pausedMinutes: 1, finished: true }, result: { accepted: true, files: 1, attempt: 2 } });
    expect(tree.attempts[0]).toMatchObject({ minutes: 10, tokens: 40, tools: [{ name: "shell", count: 2, failed: 1 }], actions: [], checks: [{ decision: "continue", confirmed: 0, total: 1, criteria: [{ description: "Файл готов", status: "missing" }] }] });
    expect(tree.attempts[1]).toMatchObject({ actions: [{ key: "mail", state: "confirmed" }], checks: [{ decision: "accept", reviewer: "local · q" }] });
    expect(tree.loose.actions.map(item => item.key)).toEqual(["old"]); expect(tree.loose.checks).toHaveLength(1);
    expect(tree.discussions.map(item => item.key)).toEqual(["k"]);
  });

  it("nests subtasks and names nothing the reader may not see", () => {
    const chain = [make("root", { title: "Секрет" }), child("a", "root"), child("b", "a"), child("c", "b"), child("hidden", "b", { title: "Чужая" })];
    const tree = taskTree(chain[2]!, context(chain, { canRead: (task: AgentTask) => !["root", "hidden"].includes(task.id) }));
    expect(tree.parents).toEqual([{ id: "root", hidden: true }, { id: "a", title: "Т a" }]);
    expect(tree.task).toMatchObject({ id: "b", current: true, children: [{ id: "c" }] }); expect(tree.hiddenChildren).toBe(1);
    expect(JSON.stringify(tree)).not.toMatch(/Секрет|Чужая/);
    expect(taskTree(chain[0]!, context(chain)).task.children[0]!.children[0]!.children.map(item => item.id)).toEqual(["c", "hidden"]);
  });

  it("survives a broken chain that points at itself, and counts what a long list leaves out", () => {
    const loop = [child("a", "b"), child("b", "a")];
    expect(taskTree(loop[0]!, context(loop)).task.children.map(item => item.id)).toEqual(["b"]);
    const many = [make("root"), ...Array.from({ length: 70 }, (_, index) => child("s" + index, "root"))];
    expect(taskTree(many[0]!, context(many)).task).toMatchObject({ more: 10 });
  });

  it("folds a check that kept repeating the same verdict and keeps the count and the newest reason", () => {
    const wait = (minute: number, reason: string, status = "missing") => ({ id: "r" + minute, at: at(minute), attempt: 1, decision: status === "missing" ? "wait_resource" : "accept", reason, criteria: [{ criterionId: "c", status, evidenceIds: [], reason: "" }] });
    const task = make("root", { attempts: [{ n: 1, executor: "x", startedAt: at(0), endedAt: at(1) }], reviews: [wait(2, "первая"), wait(3, "вторая"), wait(4, "третья"), wait(5, "готово", "confirmed")] as never });
    expect(taskTree(task, context([task])).attempts[0]!.checks).toMatchObject([{ at: at(2), until: at(4), repeats: 3, reason: "третья" }, { decision: "accept" }]);
  });

  it("measures an attempt that is still running", () => {
    const task = make("root", { state: "running", finishedAt: undefined, attempts: [{ n: 1, executor: "x", startedAt: at(30) }] });
    expect(taskTree(task, context([task]))).toMatchObject({ time: { totalMinutes: 90, workMinutes: 60, finished: false }, attempts: [{ outcome: "running", minutes: 60 }] });
  });
});
