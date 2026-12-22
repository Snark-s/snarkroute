/** Read-only: what every connected source gives on this computer, and which rows are joined with a task. No server, no writes. */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadOf, sampleActivity } from "../src/agent-ops/activity";
import { factorySaved, linkWork, localSources, toveSaved } from "../src/agent-ops/local-sources";
import { factorySource, toveSource, type ProjectedItem } from "../src/agent-ops/registry";
import type { AgentTask } from "../src/agent-ops/types";

async function main() {
  const folder = process.argv[2]!, tasks: AgentTask[] = [];
  for (const id of await readdir(folder)) try { tasks.push(JSON.parse(await readFile(join(folder, id, "task.json"), "utf8"))); } catch { /* not a task */ }
  const items: ProjectedItem[] = [];
  for (const source of [toveSource("http://127.0.0.1:4890", toveSaved()), factorySource("http://127.0.0.1:4891", factorySaved()), ...localSources("http://127.0.0.1:4317")]) {
    const started = Date.now(), context = { previous: [], errors: [] as string[], notes: [] as string[] };
    try {
      const rows = await source.fetch(context), ids = new Set(rows.map(row => row.externalId));
      const states = rows.reduce<Record<string, number>>((sum, row) => ({ ...sum, [row.state]: (sum[row.state] ?? 0) + 1 }), {});
      console.log(source.system, JSON.stringify({ rows: rows.length, unique: ids.size === rows.length, states, ms: Date.now() - started, errors: context.errors, notes: [...new Set(context.notes)] }));
      if (process.argv.includes("--show")) for (const row of rows.slice(0, 2)) console.log("   ", JSON.stringify({ ...row, detail: row.detail?.slice(0, 80) }));
      items.push(...rows.map(row => ({ ...row, system: source.system, source: "pull" as const })));
    } catch (error) { console.log(source.system, "ERROR", (error as Error).message); }
  }
  const linked = linkWork(items, tasks).filter(item => item.task);
  console.log("linked by system", JSON.stringify(linked.reduce<Record<string, number>>((sum, item) => ({ ...sum, [item.system]: (sum[item.system] ?? 0) + 1 }), {})));
  console.log("linked", linked.length, "of", items.length, JSON.stringify(linked.slice(0, 12).map(item => [item.system, item.progress, item.task!.id, item.task!.state])));
  const sample = await sampleActivity();
  console.log("load of this process", JSON.stringify(loadOf(sample, process.pid)), "processes", sample.tree?.length, sample.error ?? "");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
