import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentOps, type AgentOps } from "../agent-ops";
import { ActivityMonitor } from "../agent-ops/activity";
import type { ExecutorAdapter, ExecutorProfile } from "../agent-ops/executors";
import { parsePlan, SecretaryService } from "./service";

const profile: ExecutorProfile = { kinds: ["text", "analysis", "code_edit", "agent_tool"], editsFiles: true, shell: true, maxContextTokens: 100_000, quality: "high", pause: "none", costTier: "subscription", order: 1 };
const idleExecutor: ExecutorAdapter = {
  id: "codex_cli", label: "fake codex", profile,
  probe: async () => ({ installed: true, authenticated: true, checkedAt: new Date().toISOString(), source: "fake" }),
  resourceRequest: () => ({ class: "light", cpuSlots: 1 }),
  run: () => new Promise(() => undefined)
};

const plan = (stages: unknown[]) => JSON.stringify({ stages });
const stage = (key: string, after: string[] = []) => ({ key, title: `Этап ${key}`, goal: `Сделать этап ${key} и записать проверяемый результат`, acceptance: [`есть результат ${key}`], after });

describe("D2: Secretary", () => {
  let ops: AgentOps;
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "agent-ops-secretary-"));
    ops = await createAgentOps({ directory: join(directory, "data"), workspaceRoots: [join(directory, "data", "sandbox")], adapters: [idleExecutor], tickMs: 60_000,
      activity: new ActivityMonitor(async () => ({ at: new Date().toISOString(), ok: true, totalCpuPercent: 5, processes: [], renders: [] }), 60_000),
      telemetry: async () => ({ memory: { totalMiB: 65536, usedMiB: 8192, freeMiB: 57344 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
  });

  afterAll(async () => {
    await ops.tasks.drain();
    ops.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("validates plans strictly", () => {
    expect(parsePlan(plan([stage("a"), stage("b", ["a"])])).map(item => item.after)).toEqual([[], ["a"]]);
    expect(() => parsePlan("не json")).toThrow(/JSON/);
    expect(() => parsePlan(plan([]))).toThrow(/от 1 до 12/);
    expect(() => parsePlan(plan([stage("a", ["b"]), stage("b")]))).toThrow(/более позднего/);
    expect(() => parsePlan(plan([stage("a", ["x"])]))).toThrow(/неизвестный/);
    expect(() => parsePlan(plan([{ ...stage("a"), acceptance: [] }]))).toThrow(/критерий/);
    expect(() => parsePlan(plan([stage("a"), stage("a")]))).toThrow(/Повторный/);
  });

  it("registers the goal, plans it, dispatches ordered stages and closes it when all are accepted", async () => {
    const owner = ops.registry.owner("test");
    const message = await ops.secretary.receive(owner, { text: "Найти три заказа на анимацию\nБюджет не трогать", source: "workshop", requestKey: "k1" });
    expect(message.state).toBe("planning");
    expect((await ops.secretary.receive(owner, { text: "другой текст", requestKey: "k1" })).id).toBe(message.id);
    const goal = ops.goals.view(ops.goals.require(message.goalId!, owner));
    expect(goal).toMatchObject({ title: "Найти три заказа на анимацию", assignee: "app:secretary", source: "workshop" });
    const planTask = ops.tasks.get(message.planTaskId!)!;
    expect(planTask.spec.goalId).toBe(goal.id);

    // The executor and the Acceptor are simulated: a bad plan is re-planned, not shown to the owner.
    await writeFile(join(planTask.workdir!, "plan.json"), "{}", "utf8");
    planTask.state = "verified";
    await ops.secretary.tick();
    const replanned = ops.secretary.status().messages[0];
    expect(replanned.planAttempts).toBe(2);
    const secondPlan = ops.tasks.get(replanned.planTaskId!)!;
    await writeFile(join(secondPlan.workdir!, "plan.json"), plan([stage("a"), stage("b", ["a"])]), "utf8");
    secondPlan.state = "verified";
    await ops.secretary.tick();

    const dispatched = ops.secretary.status().messages[0];
    expect(dispatched.state).toBe("dispatched");
    const [a, b] = [ops.tasks.get(dispatched.stageIds!.a)!, ops.tasks.get(dispatched.stageIds!.b)!];
    expect(a.spec.goalId).toBe(goal.id);
    expect(b.dependsOn).toEqual([a.id]);
    expect(a.spec.permissions?.network).toBe(false);

    a.state = "blocked"; a.reason = "GPU";
    await ops.secretary.tick();
    expect(ops.goals.view(goal).progress.needsOwner).toBe(0);
    expect(ops.secretary.status().reports.some(r => r.kind === "needs_owner")).toBe(false);
    // The queue already emitted the question. Re-observing the same blocked stage must not notify again.
    const notify = vi.spyOn(ops.telegram, "notify").mockImplementation(() => undefined);
    const mail = vi.spyOn(ops.mail, "send");
    try {
      for (let i = 0; i < 2; i++) {
        await ops.tasks["block"](a, "owner_decision", "Выбрать вариант?");
        await ops.secretary.tick();
      }
      expect(ops.secretary.status().reports.filter(r => r.kind === "needs_owner")).toHaveLength(1);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(mail).toHaveBeenCalledTimes(1);
    } finally { notify.mockRestore(); mail.mockRestore(); }
    a.ownerReason = undefined;
    a.state = "verified"; b.state = "verified";
    await ops.secretary.tick();
    expect(ops.secretary.status().messages[0].state).toBe("closed");
    expect(ops.goals.require(goal.id, owner).state).toBe("done");
    expect(ops.secretary.status().reports.map(report => report.kind).reverse()).toEqual(["goal_received", "replanned", "plan_ready", "needs_owner", "stage_accepted", "stage_accepted", "goal_accepted"]);
  });

  it("re-plans around a failed stage instead of leaving the goal stuck, and gives up after three plans", async () => {
    const owner = ops.registry.owner("test");
    const message = await ops.secretary.receive(owner, { text: "Цель с неудачным этапом", requestKey: "k2" });
    const finishPlan = async (taskId: string) => { const task = ops.tasks.get(taskId)!; await writeFile(join(task.workdir!, "plan.json"), plan([stage("a")]), "utf8"); task.state = "verified"; await ops.secretary.tick(); };
    const current = () => ops.secretary.status().messages.find(item => item.id === message.id)!;
    for (let round = 1; round <= 3; round += 1) {
      await finishPlan(current().planTaskId!);
      const stageTask = ops.tasks.get(current().stageIds!.a)!;
      expect(stageTask.spec.idempotencyKey).toContain(`:p${round}:`);
      stageTask.state = "failed"; stageTask.reason = "нет доступа";
      await ops.secretary.tick();
    }
    expect(current().state).toBe("closed");
    expect(ops.goals.require(message.goalId!, owner).state).toBe("cancelled");
    const kinds = ops.secretary.status().reports.filter(report => report.goalId === message.goalId).map(report => report.kind);
    expect(kinds.filter(kind => kind === "replanned")).toHaveLength(2);
    expect(kinds[0]).toBe("goal_stalled");
  });

  it("marks a partial external registry in both digests without presenting cached requests as current", async () => {
    const service = new SecretaryService({ store: ops.store, tasks: ops.tasks, goals: ops.goals, registry: ops.registry,
      sandbox: join(directory, "partial-digest"), dailyDigest: true, now: () => Date.UTC(2030, 3, 8, 17, 30),
      workSummary: async () => ({ active: 1, needsOwner: 0, stalled: 0, unavailable: ["Внешний источник"] }) });
    await service.init();
    for (const digest of [await service.maybeDigest(), await service.maybeEveningDigest()])
      expect(digest?.text).toContain("Без свежих данных · Внешний источник");
  });

  it("uses separate morning and local evening slots, including a restart and a missed service", async () => {
    let now = Date.UTC(2031, 4, 17, 5, 59);
    let mailCalls = 0;
    const notified: string[] = [];
    async function start() {
      const secretary = new SecretaryService({ store: ops.store, tasks: ops.tasks, goals: ops.goals, registry: ops.registry,
        sandbox: join(directory, "digest-slots"), dailyDigest: true, now: () => now,
        workSummary: async () => { throw new Error("offline"); },
        onReport: report => notified.push(report.kind),
        mailDigest: async () => { mailCalls++; return { lines: ["утреннее письмо"], delivered: async () => {} }; } });
      await secretary.init();
      return secretary;
    }
    const service = await start();
    expect(await service.maybeDigest()).toBeUndefined();
    now += 60000;
    const morning = await service.maybeDigest();
    expect(morning?.kind).toBe("daily_digest");
    expect(morning?.text).toContain("Внешний реестр недоступен");
    now = Date.UTC(2031, 4, 17, 16, 59);
    expect(await service.maybeEveningDigest()).toBeUndefined();
    now += 60000;
    const [one, two] = await Promise.all([service.maybeEveningDigest(), service.maybeEveningDigest()]);
    expect(one?.kind).toBe("evening_digest");
    expect(one?.id).toBe(two?.id);
    expect(one?.text).toContain("2031-05-17");
    expect(one?.text).toContain("Внешний реестр недоступен");
    expect(one?.text).not.toContain("утреннее письмо");
    expect(notified).toEqual(["daily_digest"]);
    expect(mailCalls).toBe(1);
    const resumed = await start();
    expect(await resumed.maybeEveningDigest()).toBeUndefined();
    expect(await resumed.maybeDigest()).toBeUndefined();
    expect(resumed.status().reports.filter(item => item.kind === "evening_digest" && item.at.startsWith("2031-05-17"))).toHaveLength(1);
    now += 86400000;
    expect((await resumed.maybeEveningDigest())?.text).toContain("2031-05-18");
    expect(await ops.secretary.maybeEveningDigest()).toBeUndefined();
  });

  it("writes the morning digest on demand without touching the event reports", async () => {
    const digest = await ops.secretary.maybeDigest(true);
    expect(digest?.kind).toBe("daily_digest");
    expect(digest?.text).toMatch(/^Сводка на \d{4}-\d{2}-\d{2}: целей в работе \d+\./);
    // Point 6 of the self-learning model selection goal: the existing digest, not a new channel. These tasks
    // were finished without a real executor run, so no attempt has a model yet — the honest cold-start line.
    expect(digest?.text).toContain("Модели по измеренному качеству: пока недостаточно проверенных попыток");
    // Without the daily flag (tests, MCP-only setups) the timer never produces one by itself.
    expect(await ops.secretary.maybeDigest()).toBeUndefined();
  });

  it("names a model's measured verified rate in the digest once real attempts accumulate", async () => {
    const owner = ops.registry.owner("test");
    const now = new Date().toISOString();
    for (let i = 0; i < 3; i += 1) {
      const message = await ops.secretary.receive(owner, { text: `Цель для статистики по модели ${i}`, requestKey: `model-digest-${i}` });
      const planTask = ops.tasks.get(message.planTaskId!)!;
      await writeFile(join(planTask.workdir!, "plan.json"), plan([stage("a")]), "utf8");
      planTask.state = "verified";
      await ops.secretary.tick();
      const current = ops.secretary.status().messages.find(item => item.id === message.id)!;
      const stageTask = ops.tasks.get(current.stageIds!.a)!;
      stageTask.attempts.push({ n: 1, executor: "local_route", model: "nemotron-70b", startedAt: now, endedAt: now });
      stageTask.state = "verified";
      await ops.secretary.tick();
    }
    const digest = await ops.secretary.maybeDigest(true);
    expect(digest?.text).toContain("Модели по измеренному качеству (самообучение выбора моделей):");
    expect(digest?.text).toContain("nemotron-70b — принято 100% из 3 попыток");
  });

  it("includes the D-08 Factory metric in the morning digest", async () => {
    const secretary = new SecretaryService({ store: ops.store, tasks: ops.tasks, goals: ops.goals, registry: ops.registry,
      sandbox: join(directory, "digest-sandbox"), factoryMetric: async () => ({ ok: true, confirmedRevenueUsd: 125.5,
        publishedProducts: 7, acceptedProductsInCatalog: 7, observedAt: new Date().toISOString(), source: "test", problems: [] }) });
    await secretary.init();
    const digest = await secretary.maybeDigest(true);
    expect(digest?.text).toContain("Фабрика (D-08): подтверждённая выручка 125.5 USD, опубликовано 7 товаров");
  });

  it("keeps valid D-08 display values when an additional validation problem exists", async () => {
    const problem = "Метрика Фабрики содержит проблему";
    const secretary = new SecretaryService({ store: ops.store, tasks: ops.tasks, goals: ops.goals, registry: ops.registry,
      sandbox: join(directory, "digest-problem-sandbox"), factoryMetric: async () => ({ ok: true, confirmedRevenueUsd: 125.5,
        publishedProducts: 7, acceptedProductsInCatalog: 7, observedAt: new Date().toISOString(), source: "test", problems: [problem] }) });
    await secretary.init();
    const digest = await secretary.maybeDigest(true);
    expect(digest?.text).toContain("Фабрика (D-08): подтверждённая выручка 125.5 USD, опубликовано 7 товаров");
  });

  it("sends only one daily digest when the Factory metric is unavailable", async () => {
    let factoryReads = 0;
    const factoryMetric = async () => {
      factoryReads += 1;
      throw new Error("connection refused");
    };
    const secretary = new SecretaryService({ store: ops.store, tasks: ops.tasks, goals: ops.goals, registry: ops.registry,
      sandbox: join(directory, "digest-unavailable-sandbox"), dailyDigest: true, now: () => Date.UTC(2030, 0, 1, 7), factoryMetric });
    await secretary.init();
    expect((await secretary.maybeDigest())?.text).toContain("Фабрика (D-08): метрика недоступна — connection refused");
    expect(await secretary.maybeDigest()).toBeUndefined();
    expect(factoryReads).toBe(1);
  });

  it("publishes one digest and reads Factory once when ticks run concurrently", async () => {
    let factoryReads = 0;
    const reports: unknown[] = [];
    const secretary = new SecretaryService({ store: ops.store, tasks: ops.tasks, goals: ops.goals, registry: ops.registry,
      sandbox: join(directory, "digest-concurrent-sandbox"), dailyDigest: true, now: () => Date.UTC(2030, 0, 2, 7),
      onReport: report => reports.push(report), factoryMetric: async () => {
        factoryReads += 1;
        await Promise.resolve();
        return { ok: true, confirmedRevenueUsd: 1, publishedProducts: 2, acceptedProductsInCatalog: 2,
          observedAt: new Date().toISOString(), source: "test", problems: [] };
      } });
    await secretary.init();
    const results = await Promise.all([secretary.maybeDigest(), secretary.maybeDigest()]);
    // A concurrent call joins the running digest: the same single report, not a second one.
    expect(results[0]).toBeTruthy(); expect(results[1]).toBe(results[0]);
    expect(reports).toHaveLength(1);
    expect(factoryReads).toBe(1);
  });

  it.each([
    [null, 7, "подтверждённая выручка: отсутствует корректное подтверждённое значение"],
    [125.5, null, "опубликованные товары: отсутствует подтверждённое числовое значение"]
  ])("renders an unavailable D-08 metric when a required value is missing", async (confirmedRevenueUsd, publishedProducts, problem) => {
    const secretary = new SecretaryService({ store: ops.store, tasks: ops.tasks, goals: ops.goals, registry: ops.registry,
      sandbox: join(directory, "digest-invalid-sandbox"), factoryMetric: async () => ({ ok: true, confirmedRevenueUsd,
        publishedProducts, acceptedProductsInCatalog: 7, observedAt: new Date().toISOString(), source: "test", problems: [problem] }) });
    await secretary.init();
    const digest = await secretary.maybeDigest(true);
    expect(digest?.text).toContain(`Фабрика (D-08): метрика недоступна — ${problem}`);
    expect(digest?.text).not.toContain("нет данных");
  });

  it.each([
    [5, "Опубликованные товары расходятся: метрика 7, каталог 5"],
    [null, "Каталог товаров отсутствует или имеет неверный формат"]
  ])("keeps valid D-08 display values when catalog validation fails: %s", async (acceptedProductsInCatalog, problem) => {
    const secretary = new SecretaryService({ store: ops.store, tasks: ops.tasks, goals: ops.goals, registry: ops.registry,
      sandbox: join(directory, "digest-catalog-sandbox"), factoryMetric: async () => ({ ok: true, confirmedRevenueUsd: 125.5,
        publishedProducts: 7, acceptedProductsInCatalog, observedAt: new Date().toISOString(), source: "test", problems: [problem] }) });
    await secretary.init();
    const digest = await secretary.maybeDigest(true);
    expect(digest?.text).toContain("Фабрика (D-08): подтверждённая выручка 125.5 USD, опубликовано 7 товаров");
  });

  it("does not take goals from anonymous callers", async () => {
    await expect(ops.secretary.receive(ops.registry.anonymous?.() ?? { id: "anonymous", kind: "anonymous", label: "", policy: ops.registry.policyForAgent("anonymous") }, { text: "x" })).rejects.toThrow(/владельца или агента/);
  });
});
