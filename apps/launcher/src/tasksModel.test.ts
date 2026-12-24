import { describe, expect, it } from "vitest";
import { launchQueue, moveQueueRank, progressText, readBoardPages, taskGroups, manualStatus, needsOwnerReview, ownerAccepted, attemptChips, goalBucket, modelLabel, workerLabel, OWNER_JOB, taskBucket, usageByBucket, type GoalLike, type QueueTask } from "./tasksModel";

const NOW = Date.parse("2026-11-30T00:00:00Z");
const task = (id: string, patch: Partial<QueueTask> = {}): QueueTask => ({ id, title: "Задача", state: "verified", reason: "", agentId: "app:tove", createdAt: "2026-11-29T10:00:00Z", updatedAt: "2026-11-29T10:00:00Z", spec: {}, ...patch });

describe("visible progress receipts", () => {
  it("names the actual receipt without treating a response or file change as acceptance", () => {
    const at = new Date(NOW).toISOString();
    const text = (kind: string) => progressText({ state: "running", lastProgress: { at, kind } }, () => "12:00");
    expect(text("model_result")).toContain("ответ модели");
    expect(text("tool_result")).toContain("результат инструмента");
    expect(text("work_saved")).toContain("изменены файлы");
    expect(text("attempt_finished")).toContain("попытка завершена");
    expect(text("criterion_confirmed")).toContain("подтверждён критерий");
    expect(text("effect_confirmed")).toContain("подтверждено действие");
    expect(text("accepted")).toContain("результат принят");
    expect(text("work_saved")).toContain("12:00");
  });
  it("ignores heartbeats, unknown types and invalid times", () => {
    const waiting = "Продвижение пока не подтверждено";
    expect(progressText({ state: "running" })).toBe(waiting);
    expect(progressText({ state: "running", lastProgress: { kind: "tool_result", at: "bad" } })).toBe(waiting);
    for (const kind of ["heartbeat", "future", "toString"]) {
      expect(progressText({ state: "paused", lastProgress: { kind, at: new Date(NOW).toISOString() } })).toBeUndefined();
    }
  });
});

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
  it("uses schedule identity, limits title fallback to legacy Buzha tasks and keeps owner lookalikes", () => {
    const inbox = task("inbox", { title: "Новое название", scheduleJobId: "buzha.communications" });
    const direct = task("direct", { title: "Обработай новое входящее", scheduleJobId: null, agentId: "app:buzha", spec: { inputs: ["requested-by:owner"] } });
    const other = task("other", { title: "Ежедневная адресная коммерческая рассылка", agentId: "app:tove" });
    expect(taskBucket(inbox, new Map(), new Map())).toBe("regular");
    expect(taskBucket(direct, new Map(), new Map())).toBe("mine");
    expect(taskBucket(other, new Map(), new Map())).toBe("service");
    expect(taskBucket({ ...direct, scheduleJobId: undefined, spec: {} }, new Map(), new Map())).toBe("regular");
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
    const luna = { executor: "codex_cli", model: "gpt-5.6-luna" }, opus = { executor: "claude_code", model: "opus" };
    expect(workerLabel(luna, { ...opus, state: "scheduled" })).toMatch(/^выбран Claude · opus · раньше работал Codex · /);
    expect(workerLabel(opus, { ...opus, state: "scheduled" })).toBe("выбран Claude · opus");
    expect(workerLabel(opus, { ...opus, state: "finished" })).toBe("Claude · opus");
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

describe("board paging", () => {
  it("restarts on a reorder even if the pages contain no duplicate ids", async () => {
    const calls: number[] = [];
    const pages = [
      { revision: "a", tasks: [task("a"), task("b")] },
      { revision: "b", tasks: [task("c")] },
      { revision: "b", tasks: [task("d"), task("a")] },
      { revision: "b", tasks: [task("c")] }
    ];
    const board = await readBoardPages(async offset => {
      calls.push(offset);
      return { ...pages.shift()!, total: 3 };
    }, 2, 2);
    expect(calls).toEqual([0, 2, 0, 2]);
    expect(board.tasks.map(t => t.id)).toEqual(["d", "a", "c"]);
  });

  it("bounds retries when an old server repeats a row or the task count changes constantly", async () => {
    for (const drift of ["overlap", "count"]) {
      let calls = 0;
      await expect(readBoardPages(async offset => {
        calls++;
        const count = drift === "count" && offset ? 3 : 2;
        return { tasks: [task(drift === "count" ? String(offset) : "a")], total: count };
      }, 2, 1)).rejects.toThrow(/обнов/i);
      expect(calls).toBe(4);
    }
  });

  it("accepts a partial first page and supports a legacy response without total", async () => {
    expect(await readBoardPages(async () => ({ tasks: [task("a")], total: 7 }), 1, 1)).toMatchObject({ total: 7 });
    expect(await readBoardPages(async () => ({ tasks: [task("a")] }), 2)).toMatchObject({ total: 1 });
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
      task("inbox", { state: "paused", agentId: "app:buzha", title: "Обработай новое входящее письмо" }),
    ], new Map([[goal.id, goal]]));
    expect(rows.myOpen.map(t => t.id)).toEqual(["mine", "child"]);
    expect(rows.serviceOpen.map(t => t.id)).toEqual(["unlinked", "bound"]);
    expect(rows.serviceDone.map(t => t.id)).toEqual(["old"]);
    expect(rows.handoffReady.map(t => t.id)).toEqual(["ready"]);
    expect(rows.regularOpen.map(t => t.id)).toEqual(["inbox"]);
  });

  it("keeps closed stages in history without resurrecting them as personal actions", () => {
    const goals = ["done", "cancelled", "active"].map(state => ({ id: state, source: "workshop", createdBy: "owner", state }));
    const reviewed = ["done", "cancelled", "active", "missing"].map(id => task(id, {
      agentId: "owner", spec: { goalId: id }, reviews: [{ id: "r", decision: "accept" }]
    }));
    const rows = taskGroups([...reviewed,
      task("hold", { state: "paused", agentId: "owner", clientBound: true }),
      task("draft", { state: "paused", spec: { goalId: "done", dispatch: "manual" } })
    ], new Map(goals.map(g => [g.id, g])));
    expect(rows.reviewReady.map(t => t.id)).toEqual(["active", "missing"]);
    expect(rows.myDone.map(t => t.id)).toEqual(["done", "cancelled"]);
    expect(rows.myOpen).toHaveLength(0);
    expect(rows.handoffReady).toHaveLength(0);
    expect(rows.myPaused.map(t => t.id)).toEqual(["hold", "draft"]);
  });

  it("separates active agent work and unresolved dispatches from owner actions", () => {
    const disputed = task("disputed", { state: "paused", spec: { dispatch: "manual" }, handoffStatus: { code: "accepted", label: "Принята исполнителем" } });
    const rows = taskGroups([disputed,
      task("running-agent", { state: "running" }),
      task("checking-agent", { state: "awaiting_verification", scheduleJobId: "owner.daily" }),
      task("ready", { state: "paused", spec: { dispatch: "manual" }, handoffStatus: { code: "ready", label: "Готова к передаче" } }),
      task("running-owner", { state: "running", spec: { dispatch: "manual" } })
    ], new Map());
    expect(rows.reconciling.map(t => t.id)).toEqual(["disputed"]);
    expect(rows.handoffReady.map(t => t.id)).toEqual(["ready"]);
    expect(rows.agentWorking.map(t => t.id)).toEqual(["running-agent", "checking-agent"]);
    expect(rows.myOpen.map(t => t.id)).toEqual(["running-owner"]);
    expect(manualStatus(disputed)).toBe("Состояние запуска не подтверждено");
    expect(rows.regularOpen).toHaveLength(0);
    expect(rows.serviceOpen).toHaveLength(0);
  });

  it("does not call a manual dispatch running until the executor confirms receipt", () => {
    const sending = task("manual", { state: "running", spec: { dispatch: "manual" },
      handoffStatus: { code: "sending", label: "Отправляется" } });
    expect(manualStatus(sending)).toBe("Отправляется");
    expect(manualStatus({ ...sending, handoffStatus: undefined })).toContain("не подтверждён");
    expect(manualStatus({ ...sending, state: "paused", handoffStatus: { code: "rework", label: "Требуется доработка" } })).toBe("Требуется доработка");
  });

  it("tells a saved queue authorization apart from an owner pause and from «Готова к передаче»", () => {
    const queued = task("queued", { state: "paused", spec: { dispatch: "manual" }, handoff: { dispatches: [{ state: "scheduled" }] } });
    expect(manualStatus(queued)).toBe("В очереди");
    expect(manualStatus({ ...queued, pauseRequestedAt: "2026-12-21T19:00:00Z" })).toBe("На паузе");
    // A saved authorization is not a started attempt: without it the task is only ready to hand over.
    expect(manualStatus({ ...queued, handoff: undefined })).toBe("Готова к передаче");
    expect(manualStatus({ ...queued, handoffStatus: { code: "scheduled", label: "В очереди" } })).toBe("В очереди");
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
    expect(needsOwnerReview({ ...verified, title: "Ежедневная адресная коммерческая рассылка" }, "mine")).toBe(true);
    expect(needsOwnerReview({ ...verified, scheduleJobId: "partner.outreach" }, "mine")).toBe(false);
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


describe("owner launch queue", () => {
  it("includes only automatic pending launches and honors owner precedence, priority and FIFO", () => {
    const rows = launchQueue([task("low", { state: "queued", priority: 4 }), task("wait", { state: "waiting_resources", priority: 90 }), task("owner", { state: "waiting_executor", priority: 1, resourceOrigin: "owner" }), task("manual", { state: "queued", spec: { dispatch: "manual" } }), task("running", { state: "running" }), task("client", { state: "queued", clientBound: true }), task("paused", { state: "paused" })]);
    expect(rows.map(row => row.id)).toEqual(["owner", "wait", "low"]);
    expect(moveQueueRank(rows, "low", -1)).toEqual(["low", "wait"]);
    expect(moveQueueRank(rows, "wait", -1)).toBeUndefined();
  });
});
