import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTask, CheckResult, TaskCheck } from "./types";

export const FOREMAN_VERSION = "2.4";
export const FOREMAN_COMMIT = "1a19c20a00c3ffc046bee7d4a977401ebe38766e";
const bridge = fileURLToPath(new URL("../../../../vendor/claude-code-foreman/probe_bridge.py", import.meta.url));

export function validForemanProbe(probe: unknown): probe is string {
  return typeof probe === "string" && probe.length <= 2000 && /^(file|grep|nogrep|doc|fresh):[^\r\n]+$/.test(probe);
}

/** Only the pinned read-only checker is launched. No upstream CLI, shell, HTTP or model transport. */
export async function runForemanProbe(check: Extract<TaskCheck, { type: "foreman" }>, workspace: string | undefined, signal?: AbortSignal): Promise<CheckResult> {
  const start = Date.now();
  const result = (ok: boolean, detail: string, content?: string): CheckResult => ({ check, ok, detail, content, source: `Foreman ${FOREMAN_VERSION}@${FOREMAN_COMMIT}: ${check.probe}`, observedAt: new Date().toISOString(), durationMs: Date.now() - start });
  if (!workspace || !validForemanProbe(check.probe) || signal?.aborted) return result(false, "unknown: нет рабочей папки, проба запрещена или проверка отменена");
  return new Promise(resolveResult => {
    const child = spawn(process.env.SNARKROUTE_FOREMAN_PYTHON || "python", ["-B", bridge], { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" } });
    let output = "", finished = false;
    const finish = (value: CheckResult) => { if (finished) return; finished = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); resolveResult(value); };
    const abort = () => { child.kill(); finish(result(false, "unknown: проверка отменена или превысила 15 секунд")); };
    const timer = setTimeout(abort, 15000);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", chunk => { output += chunk.toString(); if (output.length > 64000) abort(); });
    child.stderr.on("data", () => {});
    child.stdin.on("error", () => {});
    child.on("error", error => finish(result(false, `unknown: Foreman недоступен: ${error.message}`)));
    child.on("close", code => {
      try {
        const parsed = JSON.parse(output);
        const ok = code === 0 && parsed.control_ok === true && parsed.value === true;
        finish(result(ok, parsed.value === null || !parsed.control_ok || code !== 0 ? `unknown: ${parsed.reason || "контроль проверки не прошёл"}` : ok ? "Foreman: условие подтверждено" : "Foreman: условие не выполнено", JSON.stringify(parsed)));
      } catch { finish(result(false, "unknown: Foreman не вернул корректный результат")); }
    });
    child.stdin.end(JSON.stringify({ workspace, probe: check.probe }));
  });
}

/** Exact source/output files only; hashes survive restore/sync with preserved mtimes. */
export async function proofSnapshot(task: Pick<AgentTask, "spec" | "workdir">, sourcesOnly = false): Promise<Record<string, string>> {
  const paths = new Set(task.spec.foreman?.sources ?? []);
  if (!sourcesOnly) for (const check of task.spec.checks ?? []) if (["file_exists", "file_content", "file_contains", "image"].includes(check.type) && "path" in check) paths.add(check.path);
  if (!paths.size) return {};
  if (!task.workdir) throw new Error("Нет рабочей папки для отпечатка доказательств.");
  const root = await realpath(task.workdir), snapshot: Record<string, string> = {};
  const inside = (target: string) => { const rel = relative(root, target); if (rel === ".." || rel.startsWith("..\\") || rel.startsWith("../") || isAbsolute(rel)) throw new Error("Источник доказательства вне рабочей папки."); };
  for (const path of [...paths].sort()) {
    const target = resolve(root, path); inside(target);
    let canonical: string;
    try { canonical = await realpath(target); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { snapshot[path] = "missing"; continue; } throw error; }
    inside(canonical);
    const info = await stat(canonical);
    if (!info.isFile() || info.size > 5_000_000) throw new Error("Для отпечатка нужен файл до 5 МБ.");
    snapshot[path] = createHash("sha256").update(await readFile(canonical)).digest("hex");
  }
  return snapshot;
}

export function proofFingerprint(sources: Record<string, string>, checks: CheckResult[]): string {
  return createHash("sha256").update(JSON.stringify({ sources, checks: checks.map(c => ({ check: c.check, ok: c.ok, content: c.content, detail: c.detail, truncated: c.truncated })) })).digest("hex");
}

/** A projection of the authoritative records, not a synchronised copy. */
export function foremanRegistry(tasks: AgentTask[]) {
  const controls = tasks.flatMap(t => t.result?.checks ?? []).filter(c => c.check.type === "foreman");
  const accepted = (task: AgentTask) => task.foreman?.ownerAcceptance?.reviewId === task.reviews?.at(-1)?.id && task.state === "verified" && (!task.spec.foreman || task.foreman?.status === "current") ? task.foreman?.ownerAcceptance : undefined;
  return { engine: `Claude-Code-Foreman ${FOREMAN_VERSION}`, source: "SnarkRoute Acceptor", control_ok: tasks.some(t => t.spec.foreman && t.foreman?.status === "unknown") ? null : controls.length ? controls.every(c => { try { return JSON.parse(c.content ?? "{}").control_ok === true; } catch { return false; } }) : null, inbox_new: [], registry: tasks.map(task => ({
    id: task.id, title: task.title, quote: task.contract?.originalGoal ?? task.spec.goal, source: "agent-ops", status: accepted(task) ? "accepted" : task.state, taskState: task.state, workspace: task.workdir,
    priority: task.priority >= 60 ? "high" : task.priority < 30 ? "later" : "normal", rank: 100 - task.priority,
    date: task.createdAt.slice(0, 10), touched: task.updatedAt.slice(0, 10), next: task.nextStep ?? task.reason,
    waits: task.ownerReason ? task.reason : "", _check: task.state === "verified" && (!task.spec.foreman || task.foreman?.status === "current") ? "done" : task.foreman?.status === "regressed" ? "not" : "unchecked",
    _probes: (task.result?.checks ?? []).map(c => [JSON.stringify(c.check), c.ok ? true : c.detail.startsWith("unknown:") ? null : false, c.detail]),
    comments: task.foreman?.comments ?? [], accepted: accepted(task),
    verification: { executorClaim: task.result?.summary, technical: task.state === "verified" && (!task.spec.foreman || task.foreman?.status === "current"), quality: task.reviews?.at(-1)?.reviewer ?? null, monitor: task.foreman ?? null, monitorPaused: Boolean(task.pauseRequestedAt) }
  })) };
}
