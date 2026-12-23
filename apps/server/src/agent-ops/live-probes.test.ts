import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseReview, reviewPrompt } from "./acceptor";
import { changedPages, liveProbesFor, namedPlaces, onlyLiveLeft, readKnowledgeGraph, readLauncherPages, readNamedCode } from "./live-probes";
import { QuotaLedger } from "./quota-ledger";
import { normalizeSpec } from "./tasks";
import type { AgentTask, TaskSpec } from "./types";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
const folder = async () => { const dir = await mkdtemp(join(tmpdir(), "live-probes-")); dirs.push(dir); return dir; };
const put = async (root: string, path: string, text: string) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
const spec = (...criteria: string[]) => ({ goal: "x", criteria: criteria.map((description, i) => ({ id: `c${i}`, description, review: "model" as const })) }) as TaskSpec;

describe("D-33: the Acceptor looks for itself", () => {
  it("chooses probes from the criteria and the changed files only", () => {
    expect(liveProbesFor(spec("Живой список Codex CLI обнаруживает Luna", "паспорт и graphify update"), ["apps/server/src/a.ts"])).toEqual(["executor_models", "knowledge_graph"]);
    expect(liveProbesFor(spec("Полный список моделей Google"), ["apps/launcher/src/GeminiPanel.tsx"])).toEqual(["launcher_page", "gemini_models"]);
    expect(liveProbesFor(spec("Если нужны веса: отдельная загрузка"), [])).toEqual(["local_runtimes"]);
    expect(liveProbesFor(spec("Тексты исправлены"), ["apps/launcher/src/a.test.tsx"])).toEqual([]);
    for (const type of ["live", "named_code"]) expect(() => normalizeSpec({ goal: "x", checks: [{ type } as never] })).toThrow("Неизвестный тип");
  });

  it("reads the graph's age without rebuilding it", async () => {
    const dir = await folder();
    expect(await readKnowledgeGraph(dir, [])).toContain("does not exist");
    await put(dir, "src/a.ts", "export {};"); await put(dir, "graphify-out/graph.json", JSON.stringify({ nodes: [1, 2], links: [1] }));
    await utimes(join(dir, "src/a.ts"), 1000, 1000);
    expect(JSON.parse(await readKnowledgeGraph(dir, ["src/a.ts"]))).toMatchObject({ graphIsNewerThanSources: true, nodes: 2, edges: 1 });
    await utimes(join(dir, "graphify-out/graph.json"), 500, 500);
    expect(JSON.parse(await readKnowledgeGraph(dir, ["src/a.ts"]))).toMatchObject({ graphIsNewerThanSources: false });
  });

  it("opens the code at the named places itself; an invented place and a private file are said, not shown", async () => {
    const dir = await folder(), git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    await put(dir, "app/tasks.ts", Array.from({ length: 90 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n")); await put(dir, "app/pick.ts", "// head\nexport function recommend(a: number) { return a; }\n"); await put(dir, "app/secret.ts", "export const key = 'k-123';");
    git("init", "-q"); git("add", ".");
    const report = "Сделано: `tasks.ts:50`, recommend() в `pick.ts`, `gone.ts:3`, `secret.ts:1`.";
    expect(namedPlaces(report)).toHaveLength(4);
    const text = (await readNamedCode(dir, report))!;
    expect(text).toContain("const line50 = 50;"); expect(text).toContain("function recommend"); expect(text).toContain("gone.ts:3 (нет такого файла)"); expect(text).not.toContain("k-123");
    expect(await readNamedCode(dir, "Всё готово.")).toBeUndefined();
  });

  it("opens the pages of the changed panels and says plainly when there is no stand", async () => {
    const dir = await folder();
    await put(dir, "apps/launcher/src/main.tsx", 'import { GeminiPage } from "./GeminiPanel";\nimport { FormaPage } from "./Forma";\nif (location.pathname === "/gemini") return page(<GeminiPage apiBase={apiBase} />);\nif (location.pathname.startsWith("/forma")) return page(<FormaPage />);\n');
    expect(await changedPages(dir, ["apps/launcher/src/GeminiPanel.tsx", "apps/launcher/src/styles.css"])).toEqual(["/", "/gemini"]);
    expect(await readLauncherPages(dir, [], {})).toContain("нет тестовой Мастерской");
  });

  it("only the strong judge is told about live items, and only a manual task with nothing else left stops for the owner", () => {
    const task = { spec: { goal: "x", dispatch: "manual" }, attempts: [], contract: { originalGoal: "x", expectedResult: "x", criteria: [], amendments: [] } } as unknown as AgentTask;
    expect(reviewPrompt(task, [], [], "strong")).toContain('"live" ONLY when'); expect(reviewPrompt(task, [], [], "local")).not.toContain('"live" ONLY when');
    const live = { status: "unverifiable", needs: "live" };
    expect(onlyLiveLeft(task, [live, live])).toBe(true);
    // Opus marked «not seen live» as missing on the first real review (23.12.2026); a failed server check has no mark at all.
    expect(onlyLiveLeft(task, [live, { status: "missing", needs: "live" }])).toBe(true);
    for (const other of [{ status: "missing" }, { status: "unverifiable", needs: "executor" }, { status: "unverifiable" }]) expect(onlyLiveLeft(task, [live, other])).toBe(false);
    expect(onlyLiveLeft(task, [])).toBe(false);
    expect(onlyLiveLeft({ ...task, spec: { goal: "x" } } as AgentTask, [live])).toBe(false);
    expect(parseReview(JSON.stringify({ decision: "continue", reason: "r", nextStep: "n", criteria: [{ criterionId: "c", status: "unverifiable", evidenceIds: [], reason: "r", needs: "live" }] }), ["c"]).criteria[0]!.needs).toBe("live");
    expect(parseReview(JSON.stringify({ decision: "continue", ownerReason: null, reason: "r", nextStep: "n", extra: 1, show: { files: ["a.ts"], tests: null }, criteria: [{ criterionId: "c", status: "confirmed", evidenceIds: ["e"], reason: "r", needs: null }] }), ["c"])).toMatchObject({ show: { files: ["a.ts"] } });
  });
});

describe("D-32: quota of the chosen judge", () => {
  it("is not held by the slider or a running executor, but by the owner's switch and the provider's limit", async () => {
    const ledger = new QuotaLedger(), at = new Date().toISOString(), report = (week: number) => ledger.recordQuotaReport("claude_code", { usedPercent: week, source: "test", windows: [{ id: "five_hour", label: "5 часов", usedPercent: 1, observedAt: at }, { id: "week", label: "неделя", usedPercent: week, observedAt: at, resetsAt: new Date(Date.now() + 86400_000).toISOString() }] } as never);
    ledger.limits.subscriptionUsageCapPercent = { claude: { five_hour: 100, week: 11 } }; report(63);
    expect(ledger.availability("claude_code", "subscription").usable).toBe(false);
    expect(ledger.judgeAvailability("claude_code").usable).toBe(true);
    const end = ledger.begin("claude_code"); expect(ledger.judgeAvailability("claude_code").usable).toBe(true); end();
    ledger.limits.ownerPaused = { claude: { since: at } };
    expect(ledger.judgeAvailability("claude_code")).toMatchObject({ usable: false, reason: expect.stringContaining("выключена владельцем") });
    const now = Date.now(), wait = () => Math.round((Date.parse(ledger.view("gemini_free").nextAttemptAt!) - now) / 60_000);
    const refused = () => { ledger.recordFailure("gemini_free", { class: "rate_limited", message: "429", source: "t" }); return wait(); };
    expect([refused(), refused(), refused(), refused(), refused(), refused(), refused()]).toEqual([2, 4, 8, 16, 32, 60, 60]);
    ledger.recordSuccess("gemini_free"); expect(refused()).toBe(2);
    ledger.limits.ownerPaused = {}; report(100);
    expect(ledger.judgeAvailability("claude_code").usable).toBe(false);
  });
});
