import { createHash } from "node:crypto";
import { join } from "node:path";
import type { TaskSpec } from "../agent-ops/types";

/**
 * The contract of a sub-task Buzha delegates to Codex or Claude Code.
 *
 * Until 11.11.2026 every sub-task got an empty folder inside her message folder and one check: "answer.md
 * exists". A development request ("add SMS polling", "review the Social Guard module") therefore could not
 * reach the code at all and ended as a report about why it was impossible. Now:
 *
 * - `workspace` names the real folder with the code. A git repository is worked on in a separate worktree
 *   (the shared copy is never edited in place); another folder is used as it is, one task at a time.
 * - Work in a real folder must carry at least one command check (the project's tests), so the Acceptor
 *   measures the result instead of reading a summary.
 * - Without `workspace` the old behaviour stays: a text-only sub-task in an empty folder with answer.md.
 */
export type DelegateArgs = Record<string, unknown>;
type CommandCheck = Extract<NonNullable<TaskSpec["checks"]>[number], { type: "command" }>;

export function commandChecks(value: unknown): CommandCheck[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): CommandCheck[] => {
    const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
    if (record.type !== "command" || typeof record.command !== "string" || !record.command.trim() || record.command.length > 200) return [];
    const args = Array.isArray(record.args) ? record.args.filter((arg): arg is string => typeof arg === "string" && arg.length <= 500).slice(0, 30) : undefined;
    const timeoutMs = typeof record.timeoutMs === "number" && Number.isFinite(record.timeoutMs) ? Math.min(Math.max(record.timeoutMs, 1000), 900_000) : undefined;
    return [{ type: "command", command: record.command.trim(), ...(args?.length ? { args } : {}), ...(timeoutMs ? { timeoutMs } : {}) }];
  }).slice(0, 5);
}

export function buzhaDelegateSpec(parent: { id: string; workdir: string }, args: DelegateArgs, gitRepository: boolean): { spec: TaskSpec; workspace: string; createFolder: boolean } {
  if (typeof args.goal !== "string" || !args.goal.trim() || args.goal.length > 10000) throw new Error("Нужна конкретная подзадача и общая очередь.");
  const key = createHash("sha256").update(args.goal).digest("hex").slice(0, 16);
  const acceptance = Array.isArray(args.acceptance) ? args.acceptance.filter((v): v is string => typeof v === "string").slice(0, 15) : [args.goal];
  const common = { goal: args.goal, requirements: { kind: "code_edit" as const, quality: "high" as const }, allowedExecutors: ["codex_cli", "claude_code"], acceptance,
    permissions: { fileWrite: true, shell: "tests" as const, network: false }, review: { forceStrong: true }, idempotencyKey: `buzha:${parent.id}:subtask:${key}` };
  const target = typeof args.workspace === "string" && args.workspace.trim() ? args.workspace.trim() : undefined;
  if (!target) {
    const workspace = join(parent.workdir, "subtasks", key);
    return { workspace, createFolder: true, spec: { ...common, workspace, checks: [{ type: "file_content", path: "answer.md" }],
      constraints: ["Работай только внутри этой папки: она пустая, исходников в ней нет. Запиши проверяемый результат и конкретную сводку в answer.md. Не отправляй сообщения и не меняй аккаунты."],
      budget: { wallMinutes: 10, subscriptionRuns: 2, maxTurns: 15 } } };
  }
  const checks = commandChecks(args.checks);
  if (!checks.length) throw new Error("Работа в папке с кодом требует проверки-команды в checks (например тесты проекта): {type:\"command\",command:\"pnpm\",args:[\"vitest\",\"run\",\"…\"]}. Без неё результат нечем измерить.");
  return { workspace: target, createFolder: false, spec: { ...common, workspace: target, isolation: gitRepository ? "worktree" : "shared", checks,
    constraints: [gitRepository
      ? "Меняй код в этом отдельном рабочем дереве репозитория и закоммить результат в ветку задачи. Не сливай в main, не перезапускай службы, не отправляй сообщения и не меняй аккаунты."
      : "Меняй файлы только в этой папке и только нужные для цели. Не перезапускай службы, не отправляй сообщения и не меняй аккаунты."],
    budget: { wallMinutes: 45, subscriptionRuns: 4, maxTurns: 60 } } };
}
