import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "../agent-ops/agents";
import type { AgentTaskService } from "../agent-ops/tasks";
import type { TaskSpec } from "../agent-ops/types";
import { BuzhaAgentService } from "./service";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });

// Goals 3 and 4 showed «не начата» in the Tasks tab while Buzha was working: her tasks carried no goalId.
describe("a task given to Buzha as a step of a goal is a stage of that goal", () => {
  async function fixture(assertGoal?: (goalId: string) => void) {
    const dir = await mkdtemp(join(tmpdir(), "buzha-goal-")); dirs.push(dir);
    const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 3) }), specs: TaskSpec[] = [];
    const tasks = { submit: async (_identity: unknown, spec: TaskSpec) => { specs.push(spec); return { task: { id: "t-1", spec, state: "queued", attempts: [], chain: { rootTaskId: "t-1" } }, deduplicated: false }; } } as unknown as AgentTaskService;
    const memory = (async (path?: string) => path === "/api/agent/inbox" ? { user_message_id: 7, payload: JSON.stringify({ requesterId: "mcp:asker" }) } : {}) as never;
    const service = new BuzhaAgentService({ tasks, registry, memory, workspace: () => join(dir, "work"), ...(assertGoal ? { assertGoal } : {}) });
    (service as unknown as { view: (task: unknown) => unknown }).view = task => task;
    (service as unknown as { memoryTask: () => unknown }).memoryTask = () => ({});
    return { service, specs, asker: registry.mcpClient("asker"), buzha: registry.app("buzha", "Бужа") };
  }
  it("goalId reaches both a direct Buzha step and a step created from an incoming message", async () => {
    const checked: string[] = [], f = await fixture(goalId => { checked.push(goalId); });
    await f.service.submit(f.asker, { content: "Добавь одну работу в портфолио", requestKey: "k1", quality: "high", goalId: "g-1" });
    expect(checked).toEqual(["g-1"]);
    expect(f.specs[0]).toMatchObject({ goalId: "g-1", budget: { maxTurns: 30 } });
  });
  it("a goal the requester may not drive is refused before anything is recorded; without goalId nothing changes", async () => {
    const f = await fixture(() => { throw new Error("Добавлять этапы к цели может её автор или исполнитель."); });
    await expect(f.service.submit(f.asker, { content: "Шаг чужой цели", requestKey: "k2", goalId: "g-2" })).rejects.toThrow(/автор или исполнитель/);
    expect(f.specs).toHaveLength(0);
    await f.service.submit(f.asker, { content: "Обычное поручение", requestKey: "k3" });
    expect(f.specs[0]!.goalId).toBeUndefined();
    expect(f.specs[0]!.budget).toMatchObject({ maxTurns: 8 });
  });
  // 20.11.2026: Tove's strong steps may go to buzha_free while the subscriptions are closed (D-21), judged by the strong review.
  it("a strong step with the D-21 consent carries it and may use buzha_free; without it nothing is lowered", async () => {
    const f = await fixture(() => undefined);
    await f.service.submit(f.asker, { content: "Шаг цели 14", requestKey: "k4", quality: "high", qualityFallback: "free_cloud", goalId: "g-14" });
    expect(f.specs[0]).toMatchObject({ requirements: { kind: "agent_tool", quality: "high", qualityFallback: "free_cloud" }, review: { forceStrong: true } });
    expect(f.specs[0]!.allowedExecutors).toContain("buzha_free");
    await f.service.submit(f.asker, { content: "Шаг без согласия", requestKey: "k5", quality: "high", goalId: "g-14" });
    expect(f.specs[1]!.requirements).toEqual({ kind: "agent_tool", quality: "high" });
  });
});
