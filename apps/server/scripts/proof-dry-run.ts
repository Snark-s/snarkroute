/** Runs the Acceptor's machine checks for saved tasks. Reads task.json only: no queue writes, no models, no executor. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { planProof, prepareEnvironment } from "../src/agent-ops/proof-plan";
import type { AgentTask } from "../src/agent-ops/types";
import { runCheck } from "../src/agent-ops/workspace";

const [store, ...ids] = process.argv.slice(2);
if (!store || !ids.length) throw new Error("Usage: proof-dry-run.ts <agent-ops folder> <task id>...");
for (const id of ids) {
  const task = JSON.parse(await readFile(join(store, "tasks", id, "task.json"), "utf8")) as AgentTask;
  const plan = await planProof(task);
  console.log(`\n## ${id} ${task.title}\nplan: ${plan.labels.join("; ") || "нет изменений"}${plan.omitted.length ? `\nnot shown: ${plan.omitted.join(", ")}` : ""}`);
  const ready = task.workdir ? await prepareEnvironment(task.workdir, plan.packages) : undefined;
  console.log("prepare:", ready?.ok, ready?.detail.slice(-600));
  for (const check of plan.checks) {
    if (check.type === "report" || check.type === "service_state") { console.log("skip", check.type); continue; }
    if (check.type === "command" && !ready?.ok) { console.log("not run", check.args?.join(" ")); continue; }
    const result = await runCheck(check, task.workdir);
    if (check.type === "command" || !result.ok || result.truncated) console.log(result.ok ? "ok  " : "FAIL", check.type === "command" ? check.args?.join(" ") : JSON.stringify(check), `${Math.round(result.durationMs / 1000)}s`, result.ok ? "" : result.detail.slice(-1500), result.truncated ? "(truncated)" : "");
  }
}
