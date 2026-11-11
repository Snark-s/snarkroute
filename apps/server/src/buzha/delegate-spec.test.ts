import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buzhaDelegateSpec, commandChecks } from "./delegate-spec";

const parent = { id: "t-1", workdir: join("Y:", "work", "message-49") };
const tests = [{ type: "command", command: "pnpm", args: ["vitest", "run", "src/sms.test.ts"] }];

describe("Buzha delegate: a development sub-task reaches the code", () => {
  it("a git repository is worked on in its own worktree, measured by the caller's test command", () => {
    const { spec, workspace, createFolder } = buzhaDelegateSpec(parent, { goal: "Добавить опрос SMS", workspace: "Y:\\Процесс\\SnarkRoute", checks: tests }, true);
    expect(workspace).toBe("Y:\\Процесс\\SnarkRoute"); expect(createFolder).toBe(false);
    expect(spec.isolation).toBe("worktree");
    expect(spec.checks).toEqual(tests);
    expect(spec.checks?.some(check => check.type === "file_content")).toBe(false);
    expect(spec.permissions).toMatchObject({ fileWrite: true, shell: "tests" });
    expect(spec.budget).toMatchObject({ wallMinutes: 45, maxTurns: 60 });
    expect(spec.constraints?.[0]).toMatch(/рабочем дереве/);
  });
  it("a folder without git is used as it is", () => {
    const { spec } = buzhaDelegateSpec(parent, { goal: "Починить server.py", workspace: "Y:\\Приложения\\Бужа", checks: tests }, false);
    expect(spec.isolation).toBe("shared"); expect(spec.workspace).toBe("Y:\\Приложения\\Бужа");
  });
  it("work in a real folder without a test command is refused: there would be nothing to measure", () => {
    expect(() => buzhaDelegateSpec(parent, { goal: "Добавить опрос SMS", workspace: "Y:\\Процесс\\SnarkRoute" }, true)).toThrow(/проверки-команды/);
    expect(() => buzhaDelegateSpec(parent, { goal: "x", workspace: "Y:\\Процесс\\SnarkRoute", checks: [{ type: "file_content", path: "answer.md" }] }, true)).toThrow(/проверки-команды/);
  });
  it("without a workspace it stays a text-only sub-task and says the folder has no sources", () => {
    const { spec, workspace, createFolder } = buzhaDelegateSpec(parent, { goal: "Сравнить два тарифа" }, false);
    expect(createFolder).toBe(true); expect(workspace.startsWith(join(parent.workdir, "subtasks"))).toBe(true);
    expect(spec.checks).toEqual([{ type: "file_content", path: "answer.md" }]);
    expect(spec.isolation).toBeUndefined();
    expect(spec.constraints?.[0]).toMatch(/исходников в ней нет/);
  });
  it("the same goal keeps the same idempotency key, and bad input is rejected", () => {
    const a = buzhaDelegateSpec(parent, { goal: "Одна цель" }, false), b = buzhaDelegateSpec(parent, { goal: "Одна цель", workspace: "Y:\\x", checks: tests }, false);
    expect(a.spec.idempotencyKey).toBe(b.spec.idempotencyKey);
    expect(() => buzhaDelegateSpec(parent, { goal: "  " }, false)).toThrow();
    expect(commandChecks([{ type: "command", command: "" }, { type: "tool" }, "x", { type: "command", command: "node", args: [1, "a"], timeoutMs: 5 }])).toEqual([{ type: "command", command: "node", args: ["a"], timeoutMs: 1000 }]);
  });
});
