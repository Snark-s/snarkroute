import { describe, expect, it } from "vitest";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openChatgptBrowserTask } from "./chatgpt-browser-task";
import { CHATGPT_SHIFT_CLIENT, ChatgptShiftExecutor, createChatgptShift, isChatgptBrowserTask } from "./chatgpt-shift";
import { AgentOpsError } from "./tasks";
import type { AgentIdentity, AgentTask, TaskSpec } from "./types";

const chatgpt = { id: CHATGPT_SHIFT_CLIENT, kind: "mcp" } as AgentIdentity;
const body = (extra: object = {}) => ({ request: "Заполни заявку на конкурс от моего имени и отправь", title: "Заявка на конкурс",
  url: "https://forms.yandex.ru/u/abc/", idempotencyKey: "owner-2026-12-09-contest", ...extra });
const effect = { key: "submit-form", description: "Отправить заявку", browser: { url: "https://forms.yandex.ru/u/abc/", method: "POST", selector: "button[type=submit]" },
  check: { type: "browser_read", url: "https://forms.yandex.ru/u/abc/success", text: "Спасибо" } };

/** A queue stand-in: submit records the task and starts the shift executor with a signed token, as tasks.ts does. */
function fakeOps(shift: ReturnType<typeof createChatgptShift>, startDelayMs = 20) {
  const sandbox = mkdtempSync(join(tmpdir(), "gpt-browser-")) + "\\sandbox";
  const tasks = new Map<string, AgentTask>(), prioritized: string[] = [];
  const ops = {
    registry: { policyForAgent: () => ({ workspaceRoots: [sandbox] }), owner: (via: string) => ({ id: "owner", kind: "owner", via }) },
    tasks: {
      async submit(identity: AgentIdentity, spec: TaskSpec) {
        const existing = [...tasks.values()].find(task => task.spec.idempotencyKey === spec.idempotencyKey);
        if (existing) return { task: existing, deduplicated: true };
        const task = { id: `t-${tasks.size + 1}`, title: spec.title, spec, agentId: identity.id, state: "queued", reason: "Поставлена в очередь", workdir: spec.workspace } as unknown as AgentTask;
        tasks.set(task.id, task);
        setTimeout(() => { (task as any).state = "running"; void new ChatgptShiftExecutor(shift).run({ task, workdir: spec.workspace!, prompt: spec.goal, brief: "", env: { SNARKROUTE_AGENT_TOKEN: `signed.${task.id}` },
          signal: new AbortController().signal, timeoutMs: 60_000, maxTurns: 1, log: () => {}, onPid: () => {} }); }, startDelayMs);
        return { task, deduplicated: false };
      },
      async prioritizeOwnerOrder(id: string, identity: AgentIdentity) { if (identity.kind !== "owner") throw new Error("owner only"); prioritized.push(id); },
      async refreshExecutorProbes() {},
      get: (id: string) => tasks.get(id)
    }
  };
  return { ops: ops as any, tasks, prioritized, sandbox };
}

describe("D-29: ChatGPT opens the owner's browser task for itself and gets the key at once", () => {
  it("pins the task to the ChatGPT shift, marks it as the owner's order and hands back the ticket with the signed token", async () => {
    const shift = createChatgptShift(), f = fakeOps(shift);
    const result: any = await openChatgptBrowserTask(f.ops, shift, chatgpt, body({ effects: [effect] }), { waitMs: 2000 });
    expect(result.ticket).toMatchObject({ taskId: "t-1", taskToken: "signed.t-1" });
    expect(result.instructions).toContain("D-29");
    const task = f.tasks.get("t-1")!;
    expect(task.spec).toMatchObject({ executor: "chatgpt_shift", allowedExecutors: ["chatgpt_shift"], permissions: { network: true, shell: "none" },
      checks: [{ type: "file_exists", path: "report.md" }], effects: [effect] });
    expect(task.spec.goal).toContain("Заполни заявку");
    expect(isChatgptBrowserTask(task)).toBe(true);
    expect(f.prioritized).toEqual(["t-1"]);
    expect(existsSync(task.spec.workspace!)).toBe(true);
    expect(task.spec.workspace!.startsWith(f.sandbox)).toBe(true);
  });

  it("the hourly shift never takes a browser ticket; the same key returns the same task without a second owner mark", async () => {
    const shift = createChatgptShift(), f = fakeOps(shift, 200);
    const first: any = await openChatgptBrowserTask(f.ops, shift, chatgpt, body(), { waitMs: 10 });
    expect(first.ticket).toBeNull();
    await new Promise(done => setTimeout(done, 300));
    expect((await shift.next(CHATGPT_SHIFT_CLIENT, 0)).ticket).toBeNull();
    const again: any = await openChatgptBrowserTask(f.ops, shift, chatgpt, body(), { waitMs: 1000 });
    expect(again).toMatchObject({ taskId: "t-1", deduplicated: true, ticket: { taskToken: "signed.t-1" } });
    expect(f.prioritized).toEqual(["t-1"]);
  });

  it("refuses other clients and malformed requests", async () => {
    const shift = createChatgptShift(), f = fakeOps(shift);
    await expect(openChatgptBrowserTask(f.ops, shift, { id: "mcp:snarkbridge-other", kind: "mcp" } as AgentIdentity, body())).rejects.toMatchObject({ code: "CHATGPT_ONLY" });
    await expect(openChatgptBrowserTask(f.ops, shift, { id: "owner", kind: "owner" } as AgentIdentity, body())).rejects.toBeInstanceOf(AgentOpsError);
    for (const bad of [body({ url: "file:///C:/x" }), body({ idempotencyKey: "x" }), body({ effects: [effect, effect] }),
      body({ effects: [{ ...effect, check: { ...effect.check, text: "" } }] }), body({ token: "smuggled" })]) {
      await expect(openChatgptBrowserTask(f.ops, shift, chatgpt, bad)).rejects.toMatchObject({ code: "BAD_SPEC" });
    }
    expect(f.tasks.size).toBe(0);
  });

  it("an ordinary shift ticket carries no token even when the executor has one", async () => {
    const shift = createChatgptShift(), dir = mkdtempSync(join(tmpdir(), "shift-plain-"));
    const task = { id: "t-plain", title: "Текст", agentId: "app:secretary", spec: { goal: "Напиши", permissions: { network: true } } } as unknown as AgentTask;
    void new ChatgptShiftExecutor(shift).run({ task, workdir: dir, prompt: "Напиши", brief: "", env: { SNARKROUTE_AGENT_TOKEN: "signed.t-plain" }, signal: new AbortController().signal, timeoutMs: 60_000, maxTurns: 1, log: () => {}, onPid: () => {} });
    const got: any = await shift.next(CHATGPT_SHIFT_CLIENT, 1000);
    expect(got.ticket.taskId).toBe("t-plain");
    expect(got.ticket.taskToken).toBeUndefined();
  });
});
