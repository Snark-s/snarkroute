import { describe, expect, it } from "vitest";
import { taskGroups, manualStatus, needsOwnerReview, ownerAccepted, attemptChips, goalBucket, modelLabel, OWNER_JOB, taskBucket, usageByBucket, type GoalLike, type QueueTask } from "./tasksModel";

const NOW = Date.parse("2026-11-30T00:00:00Z");
const task = (id: string, patch: Partial<QueueTask> = {}): QueueTask => ({ id, title: "Задача", state: "verified", reason: "", agentId: "app:tove", createdAt: "2026-11-29T10:00:00Z", updatedAt: "2026-11-29T10:00:00Z", spec: {}, ...patch });

describe("Tasks tab, 30.11.2026: mine first, then regular, then service", () => {
  it("a goal is the owner's only when he put it in, never when an agent did through MCP", () => {
    expect(goalBucket({ id: "g1", source: "telegram", createdBy: "app:secretary", state: "active" })).toBe("mine");
    expect(goalBucket({ id: "g2", source: "agent", createdBy: "mcp:local-agent-mode", state: "active" })).toBe("service");
    expect(goalBucket({ id: "g3", source: "workshop", createdBy: "mcp:claude-code", state: "active" })).toBe("service");
  });
  it("tasks: owner's own, regular by their job, sub-tasks follow their parent, the rest is service", () => {
    const goals = new Map<string, GoalLike>([["g-agent", { id: "g-agent", source: "agent", createdBy: "mcp:x", state: "active" }]]);
    const mailing = task("t-mail", { agentId: "app:buzha", title: "Ежедневная адресная коммерческая рассылка Сергея Козинцева за 2026-11-29" });
    const sub = task("t-sub", { agentId: "task:t-mail", title: "commit it", chain: { parentTaskId: "t-mail" } });
    const all = new Map([mailing, sub].map(t => [t.id, t]));
    expect(taskBucket(task("t1", { agentId: "owner" }), goals, all)).toBe("mine");
    expect(taskBucket(task("t2", { agentId: "app:buzha", spec: { inputs: ["requested-by:owner"] } }), goals, all)).toBe("mine");
    expect(taskBucket(mailing, goals, all)).toBe("regular");
    expect(taskBucket(sub, goals, all)).toBe("regular");
    expect(taskBucket(task("t3", { spec: { goalId: "g-agent" } }), goals, all)).toBe("service");
    expect(taskBucket(task("t4", { agentId: "mcp:golden-button-test" }), goals, all)).toBe("service");
  });
  it("the owner's regular jobs are the mailing, the digest, Buzha's inbox and his own night jobs", () => {
    expect(["partner.outreach", "secretary.digest", "buzha.communications", "owner.night-jobs.notices"].every(id => OWNER_JOB.test(id))).toBe(true);
    expect(["sentinel", "tove.goal-driver", "partner.outreach.watch", "pricing.provider-prices"].some(id => OWNER_JOB.test(id))).toBe(false);
  });
});

describe("Tasks tab: which models worked and how much was spent", () => {
  it("names models plainly and groups attempts per model", () => {
    expect(modelLabel("buzha_codex", "gpt-5.6-sol")).toBe("Codex · gpt-5.6-sol");
    expect(modelLabel("buzha_free", "nvidia/nemotron-3-ultra-550b-a55b:free")).toBe("бесплатная · nemotron-3-ultra-550b-a55b");
    expect(modelLabel("codex_cli")).toBe("Codex");
    expect(attemptChips([{ executor: "codex_cli", model: "gpt-5.6-sol", outcome: "succeeded" }, { executor: "codex_cli", model: "gpt-5.6-sol", outcome: "failed" }, { executor: "buzha_local", model: "qwen3:8b", outcome: "succeeded" }, { executor: "codex_cli", resourceWait: true }]))
      .toEqual([{ label: "Codex · gpt-5.6-sol", count: 2, ok: 1, subscription: true }, { label: "локально · qwen3:8b", count: 1, ok: 1, subscription: false }]);
  });
  it("dates usage by each real attempt and review even when its task is old", () => {
    const old = "2026-10-01T00:00:00Z", recent = "2026-11-29T00:00:00Z";
    const row = usageByBucket([task("resumed", {
      createdAt: old,
      attempts: [{ executor: "claude_code", startedAt: old }, { executor: "local_route", startedAt: recent },
        { executor: "external", startedAt: recent }, { executor: "codex_cli", startedAt: recent, resourceWait: true }],
      reviews: [{ at: old, reviewer: { executor: "claude_code" } }, { at: recent, reviewer: { executor: "codex_cli" } }],
    })], new Map(), NOW).find(item => item.bucket === "service");
    expect(row).toMatchObject({ tasks: 1, cheap: 1, subscription: 0, reviews: 1 });
  });
  it("counts the week's smart and cheap attempts per bucket, older tasks left out", () => {
    const goals = new Map<string, GoalLike>();
    const rows = usageByBucket([
      task("a", { agentId: "owner", attempts: [{ executor: "chatgpt_shift", outcome: "succeeded" }] }),
      task("b", { attempts: [{ executor: "codex_cli", model: "gpt-5.6-sol" }, { executor: "opencode_cli", model: "opencode/deepseek" }], reviews: [{ reviewer: { executor: "codex_cli", model: "gpt-5.6-sol" } }] }),
      task("old", { createdAt: "2026-11-01T00:00:00Z", attempts: [{ executor: "codex_cli" }] })
    ], goals, NOW);
    expect(rows.find(r => r.bucket === "mine")).toMatchObject({ tasks: 1, subscription: 1, cheap: 0 });
    expect(rows.find(r => r.bucket === "service")).toMatchObject({ tasks: 1, subscription: 1, cheap: 1, reviews: 1 });
  });
});

describe("Tasks board", () => {
  it("keeps linked and unlinked children, old failures and owner handoffs discoverable once", () => {
    const goal = { id: "g", source: "workshop", createdBy: "owner", state: "active", stages: [{ id: "stage" }] };
    const open = task("child", { state: "waiting_executor", chain: { parentTaskId: "mine" } });
    const rows = taskGroups([
      task("mine", { state: "running", agentId: "owner" }), task("stage", { state: "running", spec: { goalId: "g" } }),
      open, open, task("unlinked", { state: "paused", spec: { goalId: "missing" } }),
      task("old", { state: "failed" }), task("ready", { state: "paused", spec: { dispatch: "manual" } }),
      task("bound", { state: "paused", clientBound: true, spec: { dispatch: "manual" } }),
      task("inbox", { state: "paused", title: "Обработай новое входящее письмо" }),
    ], new Map([[goal.id, goal]]));
    expect(rows.myOpen.map(t => t.id)).toEqual(["mine", "child"]);
    expect(rows.serviceOpen.map(t => t.id)).toEqual(["unlinked", "bound"]);
    expect(rows.serviceDone.map(t => t.id)).toEqual(["old"]);
    expect(rows.handoffReady.map(t => t.id)).toEqual(["ready"]);
    expect(rows.regularOpen.map(t => t.id)).toEqual(["inbox"]);
  });

  it("does not call a manual dispatch running until the executor confirms receipt", () => {
    const sending = task("manual", { state: "running", spec: { dispatch: "manual" },
      handoffStatus: { code: "sending", label: "Отправляется" } });
    expect(manualStatus(sending)).toBe("Отправляется");
    expect(manualStatus({ ...sending, handoffStatus: undefined })).toContain("не подтверждён");
    expect(manualStatus({ ...sending, state: "paused", handoffStatus: { code: "rework", label: "Требуется доработка" } })).toBe("Требуется доработка");
  });
});

describe("owner delivery review", () => {
  const verified = task("review", { agentId: "owner", reviews: [{ id: "r1", decision: "accept" }] });
  it("requires personal review of a checked owner deliverable but not internal or regular work", () => {
    expect(needsOwnerReview(verified, "mine")).toBe(true);
    expect(needsOwnerReview(verified, "service")).toBe(false);
    expect(needsOwnerReview({ ...verified, spec: { dispatch: "manual" } }, "service")).toBe(true);
    expect(needsOwnerReview({ ...verified, chain: { parentTaskId: "root" } }, "mine")).toBe(false);
    expect(needsOwnerReview({ ...verified, state: "awaiting_verification" }, "mine")).toBe(false);
    expect(needsOwnerReview({ ...verified, title: "Ежедневная адресная коммерческая рассылка" }, "mine")).toBe(false);
  });
  it("acceptance belongs to a specific technical review and does not accept a later result", () => {
    const accepted: QueueTask = { ...verified, ownerReviewHistory: [{ reviewId: "r1", at: "", by: "owner", decision: "accept", note: "" }] };
    expect(ownerAccepted(accepted)).toBe(true);
    expect(needsOwnerReview(accepted, "mine")).toBe(false);
    expect(needsOwnerReview({ ...accepted, reviews: [...accepted.reviews!, { id: "r2", decision: "accept" }] }, "mine")).toBe(true);
  });
  it("counts direct owner work and Freehand correctly", () => {
    expect(taskBucket(task("direct", { resourceOrigin: "owner" }), new Map(), new Map())).toBe("mine");
    expect(attemptChips([{executor: "freehand_cli", model: "gpt-6.2-sol", outcome: "succeeded"}])[0]).toMatchObject({label: "Freehand · gpt-6.2-sol", subscription: true});
  });
});
