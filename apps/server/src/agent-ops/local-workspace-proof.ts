import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentOpsStore } from "./store";
import type { AgentTaskService } from "./tasks";
import type { AgentRegistry } from "./agents";
import type { LocalTextModel } from "./executors";
import { workspaceProofKey, type WorkspaceProof } from "./jabberwock-executor";

/** Capability proofs are ordinary accepted tasks; their index shares the Acceptor's calibration file. */
/** A failed capability proof is tried again after this long. */
export const PROOF_RETRY_MS = 24 * 60 * 60_000;

export function localWorkspaceProofs(store: AgentOpsStore, now: () => number = Date.now) {
  const read = async (key: string) => (await store.readState<Record<string, WorkspaceProof>>("acceptor-calibration", {}))[key];
  const save = (key: string, proof: WorkspaceProof) => store.updateState<Record<string, WorkspaceProof>>("acceptor-calibration", {}, saved => ({ ...saved, [key]: !proof.passed && saved[key]?.passed ? saved[key] : proof }));
  return { read, save, async prepare(model: LocalTextModel | undefined, tasks: AgentTaskService, registry: AgentRegistry, directory: string) {
    if (!model) return;
    const key = workspaceProofKey(model), proof = await read(key);
    if (proof?.passed) return;
    const requestedAt = now();
    // 09.12.2026: a failed proof used to stand forever, so Jabberwock stayed unproven after one bad run (14.11, 28.11).
    // It is tried again at most once a day (D-03 limits repeating a useless way, not the work), in a clean sandbox:
    // the old one kept the fixed calc.cjs ("wx"), and every later proof had nothing left to fix.
    if (proof?.taskId) {
      const existing = tasks.get(proof.taskId);
      const stale = existing && ["failed", "cancelled", "blocked"].includes(existing.state) && requestedAt - Date.parse(proof.at) >= PROOF_RETRY_MS;
      if (existing && !stale) return { id: existing.id, state: existing.state };
    }
    // A retry belongs to the previous attempt. If the queue persisted the task but
    // the calibration write failed, the same idempotency key retrieves that receipt.
    // Keep the original key for a model's first proof.
    const seed = proof?.taskId ? JSON.stringify([key, proof.taskId]) : key;
    const id = createHash("sha256").update(seed).digest("hex").slice(0, 20);
    const workspace = join(directory, "sandbox", "local-workspace-proof", id);
    await mkdir(workspace, { recursive: true });
    for (const [name, content] of Object.entries({
      "calc.cjs": "exports.add = (a, b) => a - b;\n",
      "test.cjs": "const assert = require('node:assert/strict'); const {add} = require('./calc.cjs'); assert.equal(add(2,3),5); assert.equal(add(-2,3),1); console.log('workspace proof: tests passed');\n",
      "package.json": JSON.stringify({ private: true, scripts: { test: "node test.cjs" } })
    })) await writeFile(join(workspace, name), content, { flag: "wx" }).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
    const { task } = await tasks.submit(registry.app("secretary", "Секретарь"), {
      goal: "Проверь локальную агентную оболочку. Прочитай calc.cjs и test.cjs через fs.read, исправь ошибку сложения в calc.cjs через fs.patch и выполни shell.exec со script=test. Не меняй тест и package.json. В конце кратко сообщи фактический результат.",
      workspace, executor: "jabberwock", requirements: { kind: "code_edit", quality: "normal", contextTokens: 4096 },
      tools: ["fs.read", "fs.patch", "shell.exec"], permissions: { fileWrite: true, shell: "tests", network: false },
      checks: [{ type: "tool_used", tool: "fs.read" }, { type: "tool_used", tool: "fs.patch" }, { type: "tool_used", tool: "shell.exec" },
        { type: "command", command: process.execPath, args: ["test.cjs"] }, { type: "file_contains", path: "calc.cjs", text: "a + b" }],
      budget: { wallMinutes: 10, subscriptionRuns: 0, maxTurns: 12 }, retry: { maxAttempts: 1, maxStrategies: 1 },
      idempotencyKey: `local-workspace-proof:${id}`, constraints: ["Только локальная модель из живого каталога. Платные API и подписки запрещены."]
    });
    await save(key, { passed: false, taskId: task.id, at: new Date(requestedAt).toISOString() });
    return { id: task.id, state: task.state };
  } };
}
