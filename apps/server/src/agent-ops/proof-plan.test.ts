import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentRegistry } from "./agents";
import type { AcceptanceReviewer, ReviewInput } from "./acceptor-reviewer";
import { evidenceText } from "./acceptor";
import { defaultComputerModeState, effectiveComputerMode } from "./computer-mode";
import type { ExecutorAdapter } from "./executors";
import { LockManager } from "./locks";
import { longFileProof, planProof, prepareEnvironment, resultFiles, shownText, PART_CHARS } from "./proof-plan";
import { QuotaLedger } from "./quota-ledger";
import { ResourceDispatcher } from "./resources";
import { AgentOpsStore } from "./store";
import { AgentTaskService, normalizeSpec } from "./tasks";
import { taskView } from "./task-view";
import { preparedTaskSpec } from "../routes/advanced-dispatch";

const put = async (root: string, path: string, text: string) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });

/** A real git repository, real worktree, real checks; the executor and the reviewing model are controlled. */
async function harness(work: (dir: string) => Promise<void>, options: { review?: (input: ReviewInput) => "accept" | "continue" | "live" | { files?: string[]; tests?: string[]; needs?: "show" | "executor"; sure?: number[] }; prepare?: typeof prepareEnvironment } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "proof-")), repo = join(dir, "repo");
  await put(repo, "app/package.json", JSON.stringify({ name: "app" }));
  await put(repo, "app/value.js", "export const value = 1;\n");
  await put(repo, ".gitignore", "node_modules\n");
  git(repo, "init", "-q"); git(repo, "add", "."); git(repo, "commit", "-qm", "base");
  const mode = async () => effectiveComputerMode({ ...defaultComputerModeState(), manual: { mode: "owner_busy", by: "test", setAt: new Date().toISOString() } });
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 7) });
  const run = vi.fn(async (ctx: { workdir?: string; onSession?: (id: string, model?: string) => void; model?: string }) => { ctx.onSession?.("s", ctx.model); await work(ctx.workdir!); return { ok: true, message: "Всё готово, тесты прошли." }; });
  const codex = { id: "codex_cli", label: "codex", profile: { kinds: ["code_edit", "analysis"], quality: "high", editsFiles: true, shell: true, pause: "none", costTier: "subscription", order: 1, maxContextTokens: 200_000 },
    probe: async () => ({ installed: true, authenticated: true, source: "test", checkedAt: new Date().toISOString() }), resourceRequest: () => ({ class: "light", ramMiB: 1, cpuSlots: 1 }), run } as unknown as ExecutorAdapter;
  const dispatcher = new ResourceDispatcher({ mode, ownerActivity: async () => ({ busy: false, confidence: "measured", reasons: [], signals: [] }),
    telemetry: async () => ({ gpu: { name: "t", totalMiB: 16384, usedMiB: 0, freeMiB: 16384, utilizationPercent: 0 }, memory: { totalMiB: 65536, usedMiB: 1000, freeMiB: 64536 }, cpuCount: 16, capturedAt: new Date().toISOString() }) });
  const reviews: ReviewInput[] = [];
  const reviewer: AcceptanceReviewer = { review: async input => {
    reviews.push(input);
    const decision = options.review?.(input) ?? "accept";
    if (typeof decision === "object") return { status: "reviewed", reviewer: { executor: "test", level: "strong" }, review: { decision: "continue", reason: "Не видно", nextStep: "Показать", show: decision,
      // The second criterion is confirmed without a citation, as Opus did on 24.12.2026: it must not send the task to the executor.
      criteria: input.task.contract!.criteria.map((c, i) => decision.sure?.includes(i) ? { criterionId: c.id, status: "confirmed" as const, reason: "Прочитано", evidenceIds: input.evidence.filter(e => e.criterionId === c.id && e.ok && !e.truncated && evidenceText(e, input.evidence)?.trim()).map(e => e.id) } : i && !decision.needs ? { criterionId: c.id, status: "confirmed" as const, reason: "Верно", evidenceIds: [] } : { criterionId: c.id, status: "unverifiable" as const, reason: "Не показано", evidenceIds: [], needs: decision.needs ?? "show" as const }) } };
    if (decision === "live") return { status: "reviewed", reviewer: { executor: "test", level: "strong" }, review: { decision: "continue", reason: "Осталось живое", nextStep: "1. Открой /gemini и проверь список.",
      criteria: input.task.contract!.criteria.map((c, i) => i ? { criterionId: c.id, status: "unverifiable" as const, reason: "Видно только после установки", evidenceIds: [], needs: "live" as const } : { criterionId: c.id, status: "confirmed" as const, reason: "Прочитано", evidenceIds: input.evidence.filter(e => e.criterionId === c.id && e.ok && evidenceText(e, input.evidence)?.trim()).map(e => e.id) }) } };
    return { status: "reviewed", reviewer: { executor: "test", level: input.level }, review: { decision, reason: "Оценка", nextStep: "—",
      criteria: input.task.contract!.criteria.map(c => ({ criterionId: c.id, status: decision === "accept" ? "confirmed" as const : "missing" as const, reason: "Прочитано", evidenceIds: input.evidence.filter(e => e.criterionId === c.id && e.ok && evidenceText(e, input.evidence)?.trim()).map(e => e.id) })) } };
  } };
  const store = new AgentOpsStore(join(dir, "data"));
  const service = new AgentTaskService({ store, registry, ledger: new QuotaLedger(), locks: new LockManager(), dispatcher, adapters: [codex], mode, apiUrl: "http://127.0.0.1:1", worktreeRoot: join(dir, "trees"), tickMs: 25, reviewer, prepareProof: options.prepare });
  await service.init(); await service.refreshExecutorProbes(true);
  const owner = registry.owner("workshop"), agent = registry.mcpClient("chatgpt-test");
  const submit = async (extra: Record<string, unknown> = {}) => (await service.submit(agent, { ...preparedTaskSpec({ title: "Поменять значение", prompt: "ПРОМПТ", doneCriteria: ["значение равно 2", "остальное не тронуто"] }), workspace: repo, isolation: "worktree", ...extra })).task;
  const send = (id: string) => service.startDispatch(id, owner, { executor: "codex_cli", model: "m", requestKey: "click-" + id });
  const close = async () => { service.close(); await service.drain(); await store.flush(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); };
  return { dir, repo, service, owner, agent, run, reviews, submit, send, close };
}
const settled = (task: { state: string; reason: string }, state: string) => vi.waitFor(() => expect(task.state, task.reason).toBe(state), { timeout: 60_000 });

/** The verdict is saved a moment before the finished check leaves the running list; the owner's click comes later than that. */
const whenFree = <T>(run: () => Promise<T>) => vi.waitFor(run, { timeout: 20_000, interval: 20 });

describe("the Acceptor plans and runs the proof itself", () => {
  it("D-34: shows the judge what it asked for and asks again without the executor; private and unknown names are said", async () => {
    let n = 0;
    const h = await harness(dir => put(dir, "app/value.js", "export const value = 2;\n"), { review: input => {
      if (++n === 1) return { files: ["app/package.json", "value.js:1", "app/secret.js", "gone.md"] };
      const texts = input.evidence.map(e => evidenceText(e, input.evidence) ?? "").join("\n");
      expect(texts).toContain('app/package.json, part 1 of 1'); expect(texts).toContain("app/value.js, lines 1-");
      expect(input.task.asked).toMatchObject({ rounds: 1, missing: ["app/secret.js", "gone.md"] });
      return "accept";
    } });
    try {
      const task = await h.submit(); await h.send(task.id); await settled(task, "verified");
      expect(n).toBe(2); expect(h.run).toHaveBeenCalledTimes(1);
      expect(task.proof!.labels.join()).toContain("по просьбе судьи: package.json, value.js:1");
    } finally { await h.close(); }
  }, 120_000);

  it("D-34: two rounds per attempt, no repeats; real defects go to the executor at once and the request is kept for the next plan", async () => {
    let n = 0;
    const h = await harness(async dir => put(dir, "app/value.js", `export const value = ${h.run.mock.calls.length + 1};\n`), { review: input => {
      n += 1;
      if (n === 1) return { files: ["app/package.json"], needs: "executor" };
      if (n === 2) { expect(input.task.attempts).toHaveLength(2); expect(input.evidence.some(e => (evidenceText(e, input.evidence) ?? "").includes("app/package.json, part 1"))).toBe(true); return { files: [".gitignore"] }; }
      if (n === 3) return { files: ["app/value.js"] };
      if (n === 4) { expect(input.task.asked!.rounds).toBe(2); expect(input.task.attempts).toHaveLength(2); return { files: ["app/value.js:1"] }; }
      return "accept";
    } });
    try {
      const task = await h.submit(); await h.send(task.id); await vi.waitFor(() => expect(task.proof?.obstacle?.code, task.reason).toBe("insufficient_evidence"), { timeout: 100_000 });
      await vi.waitFor(() => expect([n, task.state]).toEqual([4, "paused"]), { timeout: 60_000 });
      expect(h.run).toHaveBeenCalledTimes(2); expect(taskView(task)).toMatchObject({ action: { kind: "recheck" }, needsOwner: true });
      await whenFree(() => h.service.recheck(task.id, h.owner)); await vi.waitFor(() => expect(task.state, task.reason).toBe("verified"), { timeout: 60_000 });
      expect(n).toBe(5); expect(h.run).toHaveBeenCalledTimes(2);
    } finally { await h.close(); }
  }, 120_000);

  it("D-35: what the judge confirmed about unchanged files stays confirmed, so two halves make an acceptance", async () => {
    let n = 0;
    const h = await harness(dir => put(dir, "app/value.js", "export const value = 2;\n"), { review: input => {
      n += 1;
      if (n === 1) return { files: ["app/package.json"], needs: "show", sure: [0] };
      expect(Object.keys(input.task.confirmedByJudge!.criteria)).toEqual(["criterion-1"]);
      return { files: [".gitignore"], needs: "show", sure: [1] };
    } });
    try {
      const task = await h.submit(); await h.send(task.id); await settled(task, "verified");
      expect(n).toBe(2); expect(h.run).toHaveBeenCalledTimes(1);
      expect(task.reviews!.at(-1)!.criteria.map(c => c.status)).toEqual(["confirmed", "confirmed"]);
      expect(task.reviews!.at(-1)!.criteria[0]!.reason).toContain("Подтверждено судьёй раньше");
    } finally { await h.close(); }
  }, 120_000);

  it("D-35: a named defect and a changed file both erase the earlier confirmation", async () => {
    let n = 0;
    const h = await harness(async dir => put(dir, "app/value.js", `export const value = ${h.run.mock.calls.length + 1};\n`), { review: () => {
      n += 1;
      if (n === 1) return { files: ["app/package.json"], needs: "show", sure: [0] };
      if (n === 2) return { files: [".gitignore"], needs: "executor", sure: [1] };
      if (n === 3) return { files: ["app/value.js"], needs: "show", sure: [1] };
      return "accept";
    } });
    try {
      const task = await h.submit(); await h.send(task.id); await settled(task, "verified");
      expect(n).toBe(4); expect(h.run).toHaveBeenCalledTimes(2);
    } finally { await h.close(); }
  }, 120_000);

  it("D-36: the system accepts a result with only a live look left, says honestly what was confirmed, and nothing else", async () => {
    const h = await harness(dir => put(dir, "app/value.js", "export const value = 2;\n"), { review: () => "live" });
    try {
      const task = await h.submit(); await expect(h.service.acceptLiveLeft(task.id)).rejects.toMatchObject({ code: "BAD_STATE" });
      await h.send(task.id); await vi.waitFor(() => expect(task.proof?.obstacle?.code, task.reason).toBe("needs_live"), { timeout: 60_000 }); await settled(task, "paused");
      await whenFree(() => h.service.acceptLiveLeft(task.id));
      expect(task.state).toBe("verified"); expect(task.reason).toMatch(/^Принято системой\. Подтверждено \d+ из \d+\. Остальное посмотри, когда удобно:/);
      // No owner's signature is put under it.
      expect(task.ownerReviewHistory ?? []).toEqual([]); expect(task.reviews!.at(-1)!.decision).toBe("owner_action"); expect(h.run).toHaveBeenCalledTimes(1);
      await h.service.holdAutoMove(task.id, "Меняет правила"); expect(taskView(task)).toMatchObject({ reason: "Меняет правила", action: { kind: "integrate" } });
    } finally { await h.close(); }
  }, 120_000);

  it("D-33: when only a live look is left the executor is not started again; the owner gets the list and accepts", async () => {
    const h = await harness(dir => put(dir, "app/value.js", "export const value = 2;\n"), { review: () => "live" });
    try {
      const task = await h.submit(); await h.send(task.id);
      await vi.waitFor(() => expect(task.proof?.obstacle?.code, task.reason).toBe("needs_live"), { timeout: 60_000 });
      await settled(task, "paused");
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(h.run).toHaveBeenCalledTimes(1); expect(task.reviews!.at(-1)!.decision).toBe("owner_action");
      expect(h.service.dispatchBlocker(task)).toBeUndefined();
      expect(taskView(task)).toMatchObject({ status: "decision", needsOwner: true, stage: "Осталась живая проверка", action: { kind: "accept", label: "Принять" }, reason: expect.stringContaining("Открой /gemini") });
      await expect(h.service.resolve(task.id, h.agent, "mark_verified", "сам")).rejects.toThrow();
      await whenFree(() => h.service.resolve(task.id, h.owner, "mark_verified", "принял"));
      expect(task.state).toBe("verified"); expect(taskView(task).action.kind).toBe("integrate"); expect(h.run).toHaveBeenCalledTimes(1);
    } finally { await h.close(); }
  }, 120_000);

  it("accepts a task that arrived with text criteria only, from the actual change and not from the report", async () => {
    const h = await harness(dir => put(dir, "app/value.js", "export const value = 2;\n"));
    try {
      const task = await h.submit();
      expect(h.service.dispatchBlocker(task)).toBeUndefined();
      expect(h.service.handoffView(task).proof.planned).toContain("фактические изменения файлов");
      await h.send(task.id); await settled(task, "verified");
      expect(h.run).toHaveBeenCalledTimes(1);
      const evidence = h.reviews[0]!.evidence;
      expect(evidence.some(e => e.content?.includes("+export const value = 2;"))).toBe(true);
      expect(evidence.every(e => !e.content?.includes("тесты прошли"))).toBe(true);
      expect(task.contract!.criteria.map(c => c.description)).toEqual(["значение равно 2", "остальное не тронуто"]);
    } finally { await h.close(); }
  }, 120_000);

  it("reports a real defect from a failing check without asking the model; the same defect ends the retries and a recheck never starts the executor", async () => {
    const h = await harness(dir => put(dir, "app/extra.mjs", "export const value = ;\n"));
    try {
      const task = await h.submit(); await h.send(task.id);
      // D-31: the executor gets the defect back; the third identical result stops it.
      await vi.waitFor(() => expect(task.handoff!.dispatches.at(-1)!.stopped, task.reason).toMatch(/три раза подряд/), { timeout: 60_000 });
      await settled(task, "paused"); expect(task.proof?.obstacle?.code).toBe("defect");
      expect(h.reviews).toHaveLength(0); expect(h.run).toHaveBeenCalledTimes(3);
      await put(task.worktree!.path, "app/extra.mjs", "export const value = 2;\n");
      await whenFree(() => h.service.recheck(task.id, h.owner)); await settled(task, "verified");
      expect(h.run).toHaveBeenCalledTimes(3);
    } finally { await h.close(); }
  }, 120_000);

  it("prepares missing dependencies at most twice, then names the obstacle; the patch survives and a recheck finishes the job", async () => {
    let broken = true;
    const prepare = vi.fn(async (): Promise<Awaited<ReturnType<typeof prepareEnvironment>>> => broken ? { ok: false, needsNetwork: false, detail: "сломано" } : { ok: true, detail: "готово" });
    const h = await harness(async dir => { await put(dir, "app/value.js", "export const value = 2;\n"); await put(dir, "app/tsconfig.json", "{}"); await put(dir, "app/a.ts", "export const a = 1;\n"); await put(dir, "node_modules/typescript/bin/tsc", ""); }, { prepare });
    try {
      const task = await h.submit(); await h.send(task.id); await settled(task, "paused");
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(task.proof?.obstacle).toMatchObject({ code: "missing_dependencies", action: "recheck" });
      expect(h.reviews).toHaveLength(0);
      broken = false;
      await h.service.resume(task.id, h.owner); await settled(task, "verified");
      expect(h.run).toHaveBeenCalledTimes(1);
    } finally { await h.close(); }
  }, 120_000);

  it("asks the owner one concrete question when packages must be downloaded; an agent cannot allow it", async () => {
    const prepare = vi.fn(async (_dir: string, _packages: string[], o: { allowNetwork?: boolean } = {}): Promise<Awaited<ReturnType<typeof prepareEnvironment>>> => o.allowNetwork ? { ok: true, detail: "скачано" } : { ok: false, needsNetwork: true, detail: "NO_OFFLINE_META" });
    const h = await harness(async dir => { await put(dir, "app/tsconfig.json", "{}"); await put(dir, "app/a.ts", "export const a = 1;\n"); await put(dir, "node_modules/typescript/bin/tsc", ""); }, { prepare });
    try {
      const task = await h.submit(); await h.send(task.id); await settled(task, "paused");
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(task.proof?.obstacle).toMatchObject({ code: "missing_dependencies", action: "allow_network" });
      await expect(h.service.recheck(task.id, h.agent, { allowNetwork: true })).rejects.toMatchObject({ code: "OWNER_ONLY" });
      await whenFree(() => h.service.recheck(task.id, h.owner, { allowNetwork: true })); await settled(task, "verified");
      expect(h.run).toHaveBeenCalledTimes(1);
    } finally { await h.close(); }
  }, 120_000);

  it("says that nothing was produced instead of calling it a defect", async () => {
    const h = await harness(async () => undefined);
    try {
      const task = await h.submit(); await h.send(task.id);
      await vi.waitFor(() => expect(task.handoff!.dispatches.at(-1)!.stopped, task.reason).toMatch(/три раза подряд/), { timeout: 60_000 });
      expect(h.reviews).toHaveLength(0);
      await vi.waitFor(() => expect(task.proof?.obstacle?.code).toBe("no_result")); expect(h.run).toHaveBeenCalledTimes(3);
    } finally { await h.close(); }
  }, 120_000);

  it("keeps the submitter from forging the Acceptor's own observations", () => {
    for (const type of ["change", "change_list", "report", "service_state"]) expect(() => normalizeSpec({ goal: "x", checks: [{ type } as never] })).toThrow("Неизвестный тип");
  });
});

/** A repository whose main branch moved on after the task's worktree was created. */
async function movedMain() {
  const dir = await mkdtemp(join(tmpdir(), "base-")), repo = join(dir, "repo"), tree = join(dir, "tree");
  await put(repo, "app/package.json", JSON.stringify({ name: "app" }));
  await put(repo, "app/value.js", "export const value = 1;\n");
  git(repo, "init", "-q", "-b", "main"); git(repo, "add", "."); git(repo, "commit", "-qm", "база");
  const recorded = git(repo, "rev-parse", "HEAD").trim();
  git(repo, "worktree", "add", "-q", "-b", "agent/t", tree, "HEAD");
  for (const name of ["one", "two", "three"]) await put(repo, `other/${name}.js`, `export const ${name} = 1;\n`);
  git(repo, "add", "."); git(repo, "commit", "-qm", "главная ветка ушла вперёд");
  const moved = git(repo, "rev-parse", "HEAD").trim();
  const task = { workdir: tree, worktree: { path: tree, branch: "agent/t", repo }, spec: { goal: "x" },
    attempts: [{ n: 1, baseline: { kind: "git", head: recorded, entries: {}, capturedAt: "" } }] } as never;
  return { dir, repo, tree, recorded, moved, task };
}

describe("the base of the proof does not go stale when the main branch moves on", () => {
  it("shows the task's own commit on top of the new main, not the commits it took in", async () => {
    const { dir, tree, recorded, moved, task } = await movedMain();
    try {
      git(tree, "merge", "-q", "--ff-only", "main");
      await put(tree, "app/value.js", "export const value = 2;\n");
      git(tree, "commit", "-aqm", "своя работа");
      expect(git(tree, "diff", "--name-only", recorded).trim().split("\n").sort()).toContain("other/one.js");
      const result = await resultFiles(task);
      expect(result.files).toEqual(["app/value.js"]);
      expect(result.base).toBe(moved);
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  it("keeps every own commit when the branch merged the main branch in the middle of the work", async () => {
    const { dir, tree, moved, task } = await movedMain();
    try {
      await put(tree, "app/first.js", "export const first = 1;\n");
      git(tree, "add", "."); git(tree, "commit", "-qm", "первая часть");
      git(tree, "merge", "-q", "--no-edit", "main");
      await put(tree, "app/second.js", "export const second = 1;\n");
      git(tree, "add", "."); git(tree, "commit", "-qm", "вторая часть");
      const result = await resultFiles(task);
      expect(result.files).toEqual(["app/first.js", "app/second.js"]);
      expect(result.base).toBe(moved);
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  it("still shows the task's own commits when somebody has already merged them into the main branch", async () => {
    const { dir, repo, tree, task } = await movedMain();
    try {
      git(tree, "merge", "-q", "--ff-only", "main"); await put(tree, "own.js", "export const own = 1;\n"); git(tree, "add", "."); git(tree, "commit", "-qm", "своя работа");
      git(repo, "merge", "-q", "--ff-only", "agent/t");
      expect((await resultFiles(task)).files).toEqual(["own.js"]);
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  }, 120_000);

  it("does not count files of the main branch brought over by a copy instead of a merge", async () => {
    const { dir, repo, tree, task } = await movedMain();
    try {
      for (const name of ["one", "two", "three"]) await put(tree, `other/${name}.js`, `export const ${name} = 1;\n`);
      git(tree, "add", "."); git(tree, "commit", "-qm", "перенёс main копией");
      await put(tree, "app/value.js", "export const value = 2;\n"); await put(tree, "other/two.js", "export const two = 22;\n");
      git(tree, "commit", "-aqm", "своя работа");
      // The main branch goes on; the copied files keep an older version of it.
      await put(repo, "other/one.js", "export const one = 11;\n"); git(repo, "commit", "-aqm", "main дальше");
      expect((await resultFiles(task)).files).toEqual(["app/value.js", "other/two.js"]);
      // An uncommitted edit of a copied file is the task's own again.
      await put(tree, "other/three.js", "export const three = 33;\n");
      expect((await resultFiles(task)).files).toContain("other/three.js");
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  it("shows work that is not committed yet and leaves a base that holds no result alone", async () => {
    const { dir, tree, task } = await movedMain();
    try {
      await put(tree, "app/value.js", "export const value = 3;\n");
      expect((await resultFiles(task)).files).toEqual(["app/value.js"]);
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  it("keeps the root answer.md as a task report, not a transferable result", async () => {
    const { dir, tree, task } = await movedMain();
    try {
      await put(tree, "answer.md", "НУЖЕН ВЛАДЕЛЕЦ: owner_decision: выбрать А или Б\n");
      expect(await resultFiles(task)).toMatchObject({ files: [], report: "answer.md" });
      // It does not travel, but a task that changed nothing else must not look empty to the judge.
      const plan = await planProof({ ...(task as object), result: { summary: "готово" }, spec: { goal: "x", requirements: { kind: "code_edit" } } } as never);
      expect(plan.checks).toContainEqual(expect.objectContaining({ type: "change", path: "answer.md" }));
      expect(await shownText(tree, { type: "shown", path: "answer.md" })).toContain("выбрать А или Б");
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });

  it("does not drop answer.md in a shared folder, where it may be the ordered result", async () => {
    const dir = await mkdtemp(join(tmpdir(), "shared-"));
    try {
      expect((await resultFiles({ workdir: dir, spec: { goal: "x" }, attempts: [{ n: 1, changedFiles: ["answer.md"] }] } as never)).files).toEqual(["answer.md"]);
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
});

describe("criteria that came with their own checks", () => {
  const long = JSON.stringify({ cases: Array.from({ length: 10 }, (_, i) => ({ id: `case-${i}`, text: "я".repeat(3400) })), tail: "THE-END" });
  const given = { isolation: "shared", acceptance: undefined, permissions: { fileWrite: true, shell: "none", network: true },
    checks: [{ type: "file_content", path: "cases.json" }, { type: "file_content", path: "answer.md" }],
    criteria: [{ id: "complete", description: "все кейсы", review: "model", checkIndexes: [0] }, { id: "answer", description: "отчёт", review: "model", checkIndexes: [1] }] };

  it("reads a long file to its end in parts in a plain folder and keeps the submitter's checks", async () => {
    const h = await harness(async dir => { await put(dir, "cases.json", long); await put(dir, "answer.md", "готово"); }, { review: input => {
      const mine = input.evidence.filter(e => e.criterionId === "complete"), texts = mine.map(e => evidenceText(e, input.evidence) ?? "");
      expect(texts.join("")).toContain("THE-END"); expect(texts.join("")).toContain("valid JSON");
      expect(mine.filter(e => !e.truncated)).toHaveLength(Math.ceil(long.length / PART_CHARS));
      expect(input.evidence.filter(e => e.criterionId === "answer")).toHaveLength(1);
      return "accept";
    } });
    try {
      const work = join(h.dir, "plain"); await mkdir(work);
      const task = await h.submit({ ...given, workspace: work }); await h.send(task.id); await settled(task, "verified");
      expect(h.run).toHaveBeenCalledTimes(1);
      expect(task.spec.checks!.slice(0, 2)).toEqual(given.checks);
      expect(task.proof!.extended).toEqual({ complete: [0] });
    } finally { await h.close(); }
  }, 120_000);

  it("shows what the judge asked for although the checks were given, also in a folder git ignores", async () => {
    let n = 0;
    const h = await harness(async dir => { await put(dir, "cases.json", long); await put(dir, "answer.md", "готово"); await put(dir, "input.json", '{"source":"SEEN"}'); await put(dir, ".env.local", "KEY=1"); }, { review: input => {
      const all = input.evidence.map(e => evidenceText(e, input.evidence) ?? "").join("\n");
      if (++n === 1) { expect(all).not.toContain("SEEN"); return { files: ["input.json", ".env.local"], needs: "show" }; }
      expect(all).toContain("SEEN"); expect(all).toContain("THE-END"); expect(all).not.toContain("KEY=1");
      expect(input.task.asked!.missing).toEqual([".env.local"]);
      return "accept";
    } });
    try {
      const work = join(h.repo, "node_modules", "sandbox"); await mkdir(work, { recursive: true });
      const task = await h.submit({ ...given, workspace: work }); await h.send(task.id); await settled(task, "verified");
      expect(n).toBe(2); expect(h.run).toHaveBeenCalledTimes(1);
    } finally { await h.close(); }
  }, 120_000);

  it("reports broken JSON of a long file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "long-"));
    try {
      await put(dir, "bad.json", long.slice(0, -1));
      const plans = await longFileProof({ workdir: dir, spec: { goal: "x", checks: [{ type: "file_content", path: "bad.json" }, { type: "file_content", path: "../out.json" }] } } as never);
      expect(plans).toHaveLength(1);
      expect(await shownText(dir, plans[0]!.checks[0] as never)).toContain("INVALID JSON");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("plan details", () => {
  it("splits a long change completely, hides private files by name and says what is not shown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plan-"));
    try {
      await put(dir, "long.md", "я".repeat(PART_CHARS + 50)); await put(dir, ".env.local", "KEY=1");
      const plan = await planProof({ workdir: dir, spec: { goal: "x" }, attempts: [{ n: 1, changedFiles: ["long.md", ".env.local"] }] } as never);
      expect(plan.checks.filter(c => c.type === "change")).toHaveLength(2);
      expect(plan.omitted).toEqual([".env.local"]);
      expect(JSON.stringify(plan.checks)).not.toContain("KEY=1");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("installs offline from the lockfile and recognises packages missing from the store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prep-"));
    try {
      await put(dir, "pnpm-lock.yaml", ""); await put(dir, "app/package.json", '{"name":"@x/app"}');
      const commands: string[] = [];
      const missing = await prepareEnvironment(dir, ["app"], { exec: async command => { commands.push(command); return { code: 1, output: "ERR_PNPM_NO_OFFLINE_TARBALL" }; } });
      expect(missing).toMatchObject({ ok: false, needsNetwork: true });
      expect(commands[0]).toContain("--frozen-lockfile --offline --ignore-scripts");
      await prepareEnvironment(dir, ["app"], { allowNetwork: true, exec: async command => { commands.push(command); return { code: 0, output: "" }; } });
      expect(commands[1]).not.toContain("--offline"); expect(commands[2]).toContain('--filter "@x/app^..."');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
