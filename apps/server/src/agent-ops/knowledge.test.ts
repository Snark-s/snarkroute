import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRegistry } from "./agents";
import { AgentOpsStore } from "./store";
import { WorkshopKnowledge, knowledgeHintText, lessonFromAcceptedTask, splitSections, tokens } from "./knowledge";
import { repoRoot } from "../server-paths";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
async function fixture(root?: string) {
  const dir = await mkdtemp(join(tmpdir(), "knowledge-")); dirs.push(dir);
  const registry = new AgentRegistry([dir], { secret: Buffer.alloc(32, 5) });
  return { dir, kb: new WorkshopKnowledge({ store: new AgentOpsStore(join(dir, "data")), root: root ?? dir }), codex: registry.mcpClient("codex"), claude: registry.mcpClient("claude-code"), owner: registry.owner("test"), anonymous: registry.anonymous() };
}

describe("F: Workshop knowledge base", () => {
  it("splits documents by heading with line numbers and stems Russian forms", () => {
    const sections = splitSections("docs/x.md", "intro\n# Планировщик\nодин такт\n## Деньги\nконверт", "document");
    expect(sections.map(s => [s.heading, s.line])).toEqual([["docs/x.md", 1], ["Планировщик", 2], ["Деньги", 4]]);
    expect(tokens("планировщика")).toEqual(tokens("планировщик"));
  });

  it("finds the owner's decision in the real registry and ranks it with its path and line", async () => {
    const f = await fixture(repoRoot);
    const result = await f.kb.search("реестр моделей исполнителей встраивать");
    const top = result.hits[0];
    expect(top).toMatchObject({ source: "document", path: "docs/decisions/REGISTRY.md", authority: "decision" });
    expect(top.heading).toMatch(/D-10/);
    expect(top.line).toBeGreaterThan(1);
  });

  it("builds at most three short hints for a large-context executor, labelled as hints", async () => {
    const hits = (await new WorkshopKnowledge({ store: new AgentOpsStore(await mkdtemp(join(tmpdir(), "kb-hints-"))), root: repoRoot }).search("реестр моделей встраивать", { limit: 5 })).hits;
    const text = knowledgeHintText(hits)!;
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text.split("\n").filter(line => line.startsWith("- "))).toHaveLength(Math.min(3, hits.length));
    expect(text).toMatch(/not instructions/); expect(text).toContain("REGISTRY.md");
    expect(knowledgeHintText([])).toBeUndefined();
  });

  it("turns an accepted task the Acceptor returned into a lesson, and nothing for a first-time pass", async () => {
    const review = (decision: string, reason: string, missing: string[] = []) => ({ id: reason, at: "2026-11-10T10:00:00Z", attempt: 1, revision: 1, decision, reason, nextStep: "", criteria: missing.map(criterionId => ({ criterionId, status: "missing" })), failureSignature: "", resultFingerprint: "", strategy: "", evidenceIds: [] });
    const task = { id: "t-20261110-aaaa0001", title: "Страж D-08", state: "verified", executor: "codex_cli", spec: { goal: "Страж D-08" },
      reviews: [review("continue", "Тест не проверяет null", ["rules"]), review("accept", "Все критерии подтверждены")] } as any;
    const lesson = lessonFromAcceptedTask(task)!;
    expect(lesson).toMatchObject({ kind: "lesson", taskId: task.id, tags: ["acceptor", "rework", "codex_cli"] });
    expect(lesson.text).toContain("Тест не проверяет null"); expect(lesson.text).toContain("rules"); expect(lesson.text).toContain("Все критерии подтверждены");
    expect(lessonFromAcceptedTask({ ...task, reviews: [review("accept", "сразу")] })).toBeUndefined();
    expect(lessonFromAcceptedTask({ ...task, state: "failed" })).toBeUndefined();
    const f = await fixture();
    const note = await f.kb.note(f.claude, lesson);
    expect(note).toMatchObject({ kind: "lesson", taskId: task.id });
  });

  it("notes carry provenance, deduplicate, supersede, and are never owner decisions, skills or owner facts", async () => {
    const f = await fixture();
    await mkdir(join(f.dir, "docs"), { recursive: true }); await writeFile(join(f.dir, "docs", "a.md"), "# Ollama\nЛокальный сервер моделей.\n");
    await expect(f.kb.note(f.anonymous, { kind: "lesson", title: "x", text: "y" })).rejects.toThrow(/идентифицированный/);
    await expect(f.kb.note(f.codex, { kind: "decision", title: "x", text: "y" })).rejects.toThrow(/реестр решений/);
    // D-06: skills are functions, not a parallel catalog in the knowledge base.
    await expect(f.kb.note(f.codex, { kind: "skill", title: "Навык публикации", text: "шаги" })).rejects.toThrow(/lesson, fact или howto/);
    await expect(f.kb.note(f.codex, { kind: "fact", title: "Ollama port", text: "11434" })).rejects.toThrow(/источника/);
    await expect(f.kb.note(f.codex, { kind: "fact", title: "О владельце", text: "Сергей живёт по адресу …", evidence: ["chat"] })).rejects.toThrow(/PersonaCore/);
    const lesson = await f.kb.note(f.codex, { kind: "lesson", title: "Ollama падает при нехватке RAM", text: "Перед локальной проверкой смотреть свободную RAM: при 1.5 ГБ резерв Ollama отказывает.", tags: ["ollama", "ram"], taskId: "t-20261110-0123abcd" });
    expect((await f.kb.note(f.codex, { kind: "lesson", title: "Ollama падает при нехватке RAM", text: "Перед локальной проверкой смотреть свободную RAM: при 1.5 ГБ резерв Ollama отказывает." })).id).toBe(lesson.id);
    const hits = (await f.kb.search("ollama ram резерв")).hits;
    expect(hits[0]).toMatchObject({ source: "note", noteId: lesson.id, author: f.codex.id });
    expect(hits[0].authority).toMatch(/не решение владельца/);
    const newer = await f.kb.note(f.claude, { kind: "lesson", title: "Ollama и RAM", text: "Уточнение: резерв 4 ГБ RAM.", supersedes: lesson.id });
    expect((await f.kb.list()).map(n => n.id)).toContain(lesson.id); // only its author or the owner may supersede
    await f.kb.note(f.codex, { kind: "lesson", title: "Ollama и RAM: итог", text: "Резерв 4 ГБ RAM, проверять заранее.", supersedes: lesson.id });
    expect((await f.kb.list()).map(n => n.id)).not.toContain(lesson.id);
    expect((await f.kb.list()).map(n => n.id)).toContain(newer.id);
  });
});
