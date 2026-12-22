import { join } from "node:path";
import { serverLaunchSource } from "../../../../scripts/workshop-source.mjs";
import type { AgentOps } from "../agent-ops";
import { runCheck } from "../agent-ops/workspace";
import { repoRoot } from "../server-paths";
import { autonomousApps, startAutonomousApp, stopAutonomousApp, type AutonomousAppId } from "./autonomous-apps";
import { sentinelDataDir, workshopDiagnostics } from "./sentinel-runtime";
import { restartSnarkBridge } from "./snarkbridge-local";
import { WorkshopApply, workshopJournal } from "./workshop-apply";
import { componentVersions } from "./workshop-components";
import { launchSource, versionDiagnostics } from "./workshop-version";

const BUILDS = {
  packages: ["pnpm", ["--filter", "@snarkroute/server^...", "run", "build"], 600_000],
  typecheck: ["pnpm", ["--filter", "@snarkroute/server", "exec", "tsc", "--noEmit", "-p", "tsconfig.json"], 300_000],
  interface: ["node", ["scripts/start-launcher.mjs", "--frontend-only"], 300_000],
} as const;

/** Stops through the program's own command and waits for it to finish its current action before starting it again. */
async function restartApp(id: AutonomousAppId) {
  const stopped = await stopAutonomousApp(id, 180_000);
  if (stopped.running) {
    // The stop was accepted, so the owner's wish to keep it running must survive this failure.
    await startAutonomousApp(id).catch(() => undefined);
    throw new Error(`${autonomousApps[id].label} за три минуты не закончил текущее действие`);
  }
  await startAutonomousApp(id);
}

export const serverStartedAt = () => new Date(Date.now() - process.uptime() * 1000).toISOString();
export const readComponentVersions = () => componentVersions(repoRoot, { startedAt: serverStartedAt(), ports: Object.fromEntries(Object.values(autonomousApps).map(app => [app.id, app.port])) });

let shared: WorkshopApply | undefined;
/** One run at a time for the whole Workshop, so one instance. */
export function workshopApply(ops: AgentOps): WorkshopApply {
  return shared ??= new WorkshopApply({
    dir: sentinelDataDir(), components: readComponentVersions, own: () => versionDiagnostics(repoRoot), launched: launchSource,
    source: () => serverLaunchSource(repoRoot),
    tasks: () => ({ all: ops.tasks.list({ limit: Infinity }).map(task => task.id), working: ops.tasks.workingTasks() }),
    hold: on => ops.tasks.holdStarts(on),
    build: async step => {
      const [command, args, timeoutMs] = BUILDS[step], result = await runCheck({ type: "command", command, args: [...args], timeoutMs }, repoRoot);
      if (!result.ok) throw new Error(result.detail.slice(-1200));
    },
    restart: { snarkbridge: restartSnarkBridge, ...Object.fromEntries((Object.keys(autonomousApps) as AutonomousAppId[]).map(id => [id, () => restartApp(id)])) },
    restartServer: async () => (await import("../agent-ops/service-restart")).serviceRestart(() => ops.tasks.list({ limit: 10_000 }))
      .restart(ops.registry.owner("workshop"), "snarkroute", "Кнопка «Применить изменения»"),
    backup: async () => (await workshopDiagnostics()).backup,
  });
}

export function readWorkshopJournal(limit?: number) {
  const dir = sentinelDataDir(), agentOps = process.env.AGENT_OPS_DATA_DIR?.trim() || join(repoRoot, "apps", "server", "data", "agent-ops");
  return workshopJournal({ apply: join(dir, "apply.jsonl"), rollback: join(dir, "rollback.jsonl"), tickets: join(dir, "tickets.jsonl"), restarts: join(agentOps, "service-restart.jsonl") }, limit);
}
