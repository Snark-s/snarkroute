import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GithubSources, isNetworkError } from "./github";
import { RADAR_MAX_RETRIES, TechRadarService, radarRetryDelay } from "./service";
import { analysis, snapshot } from "./tech-radar.test";
import { radarIntegrationTask } from "../../routes/tech-radar";
import { preparedTaskSpec } from "../../routes/advanced-dispatch";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function directory() { const root = await mkdtemp(join(tmpdir(), "tech-radar-robust-")); roots.push(root); return root; }

describe("network failures are retried, not fatal", () => {
  it("a fetch that never reached GitHub is repeated; a 404 is not", async () => {
    let calls = 0;
    const flaky = vi.fn(async () => { if (++calls < 3) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } } as never); return new Response(JSON.stringify({ name: "studio" })); });
    const client = new GithubSources({ directory: await directory(), fetchImpl: flaky as typeof fetch, retryDelayMs: 1 });
    await expect(client.request("/repos/demo/studio")).resolves.toEqual({ name: "studio" });
    expect(flaky).toHaveBeenCalledTimes(3);
    const down = new GithubSources({ directory: await directory(), fetchImpl: vi.fn(async () => { throw new TypeError("fetch failed"); }) as typeof fetch, retryDelayMs: 1 });
    await expect(down.request("/repos/demo/studio")).rejects.toThrow(/^Сеть: GitHub не ответил/);
    expect(isNetworkError(new TypeError("fetch failed"))).toBe(true);
    expect(isNetworkError(new Error("Репозиторий недоступен"))).toBe(false);
  });
  it("classifies what is worth waiting for", () => {
    expect(radarRetryDelay(new Error("Сеть: GitHub не ответил (ENOTFOUND). Повторю позже."), 0)?.delayMs).toBe(60_000);
    expect(radarRetryDelay(new Error("Codex: usage limit reached, try again at 15:00"), 3)?.delayMs).toBe(30 * 60_000);
    expect(radarRetryDelay(new Error("Не удалось проверить анализ: citations"), 0)).toBeUndefined();
  });
});

describe("the queue waits for quota and network instead of failing", () => {
  it("no usable subscription: the job waits with the exact reason and no model call", async () => {
    let clock = Date.parse("2026-12-09T10:00:00Z");
    const analyse = vi.fn(async (_snapshot: unknown, _catalog: unknown, _provider?: string) => structuredClone(analysis));
    const gate = vi.fn(async () => clock < Date.parse("2026-12-09T11:00:00Z")
      ? { wait: { reason: "codex_cli: квота исчерпана; claude_code: квота исчерпана", until: Date.parse("2026-12-09T11:00:00Z") } }
      : { provider: "claude-subscription" as const });
    const radar = new TechRadarService({ directory: await directory(), collect: vi.fn(async () => structuredClone(snapshot)), analyse, inventory: async () => [], now: () => new Date(clock), gate });
    try {
      await radar.enqueue("https://github.com/demo/studio");
      await radar.drain();
      expect(analyse).not.toHaveBeenCalled();
      const health = await radar.health();
      expect(health.state).toBe("waiting");
      expect(health.waiting).toMatchObject({ project: "studio", reason: expect.stringContaining("квота исчерпана"), until: "2026-12-09T11:00:00.000Z" });
      clock = Date.parse("2026-12-09T11:01:00Z");
      await radar.drain();
      expect(analyse).toHaveBeenCalledTimes(1);
      expect(analyse.mock.calls[0][2]).toBe("claude-subscription");
      expect((await radar.health()).state).toBe("idle");
      expect((await radar.health()).completed24h).toBe(1);
    } finally { await radar.close(); }
  });

  it("a network error re-queues with backoff; after the limit the job fails with the history", async () => {
    let clock = Date.parse("2026-12-09T10:00:00Z");
    const collect = vi.fn(async () => { throw new Error("Сеть: GitHub не ответил (ENOTFOUND). Повторю позже."); });
    const radar = new TechRadarService({ directory: await directory(), collect, analyse: vi.fn(), inventory: async () => [], now: () => new Date(clock) });
    try {
      await radar.enqueue("https://github.com/demo/studio");
      for (let round = 0; round <= RADAR_MAX_RETRIES; round++) { await radar.drain(); clock += 2 * 3_600_000; }
      await radar.drain();
      const state = await radar.catalog();
      expect(collect).toHaveBeenCalledTimes(RADAR_MAX_RETRIES + 1);
      expect(state.jobs[0]).toMatchObject({ status: "failed", retries: RADAR_MAX_RETRIES });
      expect(state.jobs[0].error).toMatch(/После 6 ожиданий: Сеть/);
      expect((await radar.health()).state).toBe("attention");
    } finally { await radar.close(); }
  });
});

describe("intake from the owner's channels", () => {
  it("GitHub links go to research once, other links are returned untouched, mentions keep the source", async () => {
    const radar = new TechRadarService({ directory: await directory(), collect: vi.fn(async () => structuredClone(snapshot)), analyse: vi.fn(async () => structuredClone(analysis)), inventory: async () => [] });
    try {
      const first = await radar.intake("Смотри https://github.com/demo/studio. И статья https://example.com/post, ещё раз https://github.com/Demo/Studio/tree/main", "telegram:radar-1");
      expect(first.accepted).toHaveLength(2);
      expect(first.accepted.filter(item => !item.duplicate)).toHaveLength(1);
      expect(first.unsupported).toEqual([{ url: "https://example.com/post", reason: expect.stringContaining("только публичные GitHub") }]);
      const again = await radar.intake("https://github.com/demo/studio", "telegram:radar-2", "второй канал");
      expect(again.accepted[0].duplicate).toBe(true);
      const project = (await radar.catalog()).projects[0];
      expect(project.mentions?.map(item => item.source)).toEqual(["telegram:radar-1", "telegram:radar-2"]);
      await expect(radar.intake("без ссылок", "owner")).rejects.toThrow(/нет ссылок/);
    } finally { await radar.close(); }
  });
});

describe("research becomes a prepared integration task", () => {
  it("card and prompt come only from the research; the task waits for the owner's dispatch", async () => {
    const radar = new TechRadarService({ directory: await directory(), collect: vi.fn(async () => structuredClone(snapshot)), analyse: vi.fn(async () => structuredClone(analysis)), inventory: async () => [] });
    try {
      await radar.enqueue("https://github.com/demo/studio"); await radar.drain();
      const project = (await radar.catalog()).projects[0], research = project.research.at(-1)!;
      const input = radarIntegrationTask(project, research, "из канала владельца");
      const spec = preparedTaskSpec(input);
      expect(spec).toMatchObject({ dispatch: "manual", isolation: "worktree", idempotencyKey: `tech-radar:${project.id}:${research.id}` });
      expect(spec.handoff?.card?.title).toContain("studio");
      expect(spec.handoff?.prompt).toContain("https://github.com/demo/studio");
      expect(spec.handoff?.prompt).toContain("лицензия MIT");
      expect(spec.handoff?.prompt).toContain("docs/CONNECTING-NEW-ENTITY.md");
      expect(spec.handoff?.prompt).toContain("из канала владельца");
      expect(spec.acceptance).toEqual(analysis.testPlan.success);
    } finally { await radar.close(); }
  });
  it("«Испытать» prepares a separate test task: stand and estimate first, install only after the owner's yes", async () => {
    const radar = new TechRadarService({ directory: await directory(), collect: vi.fn(async () => structuredClone(snapshot)), analyse: vi.fn(async () => structuredClone(analysis)), inventory: async () => [] });
    try {
      await radar.enqueue("https://github.com/demo/studio"); await radar.drain();
      const project = (await radar.catalog()).projects[0], research = project.research.at(-1)!;
      const spec = preparedTaskSpec(radarIntegrationTask(project, research, undefined, "test"));
      expect(spec).toMatchObject({ dispatch: "manual", isolation: "worktree", idempotencyKey: `tech-radar:test:${project.id}:${research.id}` });
      expect(spec.handoff?.card?.title).toContain("испытать по плану проверки");
      expect(spec.handoff?.prompt).toContain("# Технорадар → испытание: studio");
      expect(spec.handoff?.prompt).toContain("Без ответа «да» дальше не идти.");
      expect(spec.handoff?.prompt).not.toContain("build/<дата>-<тема>");
      const saved = await radar.recordHandoff(project.id, "task-1", research.id, "test");
      expect(saved.testHandoff).toMatchObject({ taskId: "task-1", researchId: research.id });
      expect(saved.handoff).toBeUndefined();
    } finally { await radar.close(); }
  });
});
