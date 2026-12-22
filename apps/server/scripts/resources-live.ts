/**
 * What the six profiles and the watched programs would mean on this computer right now. Reads meters and saved settings
 * only: nothing is switched, reserved, unloaded, closed or written.
 * node --import tsx scripts/resources-live.ts <agent-ops data folder>
 */
import { readdir, readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { join } from "node:path";
import { ActivityMonitor, assessOwnerActivity } from "../src/agent-ops/activity";
import { COMPUTER_PROFILES, defaultComputerModeState, effectiveComputerMode, type ComputerModeState, type ComputerProfileId } from "../src/agent-ops/computer-mode";
import { ResourceDispatcher, type Telemetry } from "../src/agent-ops/resources";
import { readGpuTelemetry } from "../src/services/local-runtime-supervisor";
import { readOllamaStatus } from "../src/services/ollama-local";

async function main() {
  const folder = process.argv[2]; if (!folder) throw new Error("Нужна папка agent-ops.");
  const state: ComputerModeState = { ...defaultComputerModeState(), ...JSON.parse(await readFile(join(folder, "computer-mode.json"), "utf8").catch(() => "{}")) };
  const monitor = new ActivityMonitor(); for (let i = 0; i < 3; i += 1) await monitor.refresh();
  const samples = monitor.recent(), assess = () => assessOwnerActivity(samples, { ownerApps: state.ownerApps, appRules: state.appRules, ownProcessNames: ["ollama", "ollama app", "ollama_llama_server", "llama-server", "sd-server", "codex", "claude"], heavyLeaseActive: false, maxAgeMs: 600_000 });
  const total = Math.round(totalmem() / 1024 ** 2), free = Math.round(freemem() / 1024 ** 2), gpu = await readGpuTelemetry();
  const telemetry: Telemetry = { ...(gpu ? { gpu } : {}), memory: { totalMiB: total, usedMiB: total - free, freeMiB: free }, cpuCount: 16, capturedAt: new Date().toISOString() };
  const activity = assess(), open = new Set(samples.at(-1)?.open ?? []);
  console.log("MEASURED", JSON.stringify({ ok: samples.every(sample => sample.ok), programs: open.size, watchedOpen: state.ownerApps.filter(name => open.has(name)), activity: { busy: activity.busy, apps: activity.apps, reasons: activity.reasons, signals: activity.signals }, ram: telemetry.memory, gpu }));
  for (const id of Object.keys(COMPUTER_PROFILES) as ComputerProfileId[]) {
    const as = effectiveComputerMode({ ...state, manual: { mode: COMPUTER_PROFILES[id].mode, profileId: id, by: "check", setAt: new Date().toISOString() } });
    const dispatcher = new ResourceDispatcher({ telemetry: async () => telemetry, mode: async () => as, ownerActivity: async () => activity }), base = { holder: "check", agentId: "check", purpose: "check", origin: "agent" as const };
    const heavy = await dispatcher.preview({ ...base, class: "heavy", vramMiB: 8192, ramMiB: 4096 }), light = await dispatcher.preview({ ...base, class: "light", ramMiB: 512 });
    console.log("PROFILE", id, "| heavy:", heavy.granted ? "начнётся" : heavy.reason, "| light:", light.granted ? "начнётся" : light.reason);
  }
  const ollama = await readOllamaStatus(); console.log("OLLAMA", JSON.stringify({ online: ollama.online, resident: ollama.residentVramMiB }));
  // Every stopped order that waits for the owner must reach the Secretary; the others must say why they do not.
  const blocked: Array<{ owner?: string; reason: string }> = [];
  for (const name of await readdir(join(folder, "tasks"))) { const task = await readFile(join(folder, "tasks", name, "task.json"), "utf8").then(JSON.parse).catch(() => undefined); if (task?.state === "blocked") blocked.push({ owner: task.ownerReason, reason: String(task.reason).slice(0, 90) }); }
  console.log("BLOCKED", blocked.length, "to the owner", blocked.filter(row => row.owner).length, JSON.stringify(blocked.filter(row => !row.owner)));
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
