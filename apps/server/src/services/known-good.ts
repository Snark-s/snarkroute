import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SentinelRunResult } from "./sentinel";
import type { launchSource } from "./workshop-version";

/**
 * The last versions of the Workshop that were proven by running: committed code that stayed up long enough while the
 * Sentinel saw the server, its packages and the interface built from exactly that code. scripts/workshop-rollback.mjs
 * returns to them.
 */
export type KnownGood = { revision: string; sourceHash: string; frontendBuild: string; startedAt: string; verifiedAt: string; lastSeenAt: string };
export const PROVEN_AFTER_MS = 10 * 60_000;
const KEEP = 10;

/** Why the running version is not proven yet, or undefined when it is. */
export function notProven(source: ReturnType<typeof launchSource>, run: Pick<SentinelRunResult, "diagnostics" | "tiles">, uptimeMs: number): string | undefined {
  const info = run.diagnostics;
  if (!source) return "Сервер запущен без сведений о ревизии";
  if (source.dirty) return "Сервер запущен с незакоммиченными правками";
  if (info?.server?.state !== "ok") return "Исходники на диске отличаются от запущенных";
  if (info.packages?.state !== "ok") return "Сборки пакетов не соответствуют исходникам";
  if (info.frontend?.state !== "ok" || !info.frontend.build) return "Сборка интерфейса не соответствует исходникам";
  if (!info.queue || info.queue.state === "unknown") return "Очередь задач не прочитана";
  if (run.tiles.some(tile => tile.tileId === "snarkroute" && tile.status !== "ok")) return "Сервер не прошёл проверку Смотрителя";
  if (uptimeMs < PROVEN_AFTER_MS) return `Сервер работает меньше ${PROVEN_AFTER_MS / 60_000} минут`;
  return undefined;
}

export async function readKnownGood(dir: string): Promise<KnownGood[]> {
  const text = await readFile(join(dir, "known-good.json"), "utf8").catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; });
  if (!text) return [];
  const versions = (JSON.parse(text) as { versions?: KnownGood[] }).versions;
  if (!Array.isArray(versions)) throw new Error("known-good.json is damaged");
  return versions;
}

export async function recordKnownGood(dir: string, run: SentinelRunResult, source: ReturnType<typeof launchSource>, startedAt: Date, now: Date) {
  const reason = notProven(source, run, now.getTime() - startedAt.getTime());
  const versions = await readKnownGood(dir);
  if (reason) return { versions, reason };
  const at = now.toISOString(), frontendBuild = run.diagnostics!.frontend!.build!;
  const same = versions.find(item => item.revision === source!.revision && item.frontendBuild === frontendBuild);
  const next = [same ? { ...same, lastSeenAt: at } : { revision: source!.revision, sourceHash: source!.sourceHash, frontendBuild, startedAt: startedAt.toISOString(), verifiedAt: at, lastSeenAt: at },
    ...versions.filter(item => item !== same)].slice(0, KEEP);
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `known-good.${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify({ versions: next }, null, 2), "utf8");
  await rename(temp, join(dir, "known-good.json"));
  return { versions: next };
}
