import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { Sentinel, SENTINEL_INTERVAL_MS, defaultSentinelTiles, type SentinelAction, type SentinelDiagnostics, type SentinelRunResult, type SentinelTicket, type SentinelTile } from "./sentinel";
import { repoRoot } from "./system-update";
import { autonomousAppIntent, isAutonomousAppId, startAutonomousApp, type AutonomousAppId, type AutonomousAppIntent } from "./autonomous-apps";
import { recordKnownGood, type KnownGood } from "./known-good";
import { launchSource } from "./workshop-version";
import { defaultSnarkDeployDeps, type BackupRunStatus } from "./snarkdeploy-backup";

/** First check shortly after startup so the API is already listening. */
export const SENTINEL_FIRST_RUN_MS = 30_000;
/** Passport and "deployed = main" drift is checked once a day (and on the first run after start). */
export const PASSPORT_CHECK_INTERVAL_MS = 24 * 60 * 60_000;

export type PassportCheckResult = { version?: string; errors: string[]; warnings: string[] };

const DISK_WARNING_BYTES = 5 * 1024 ** 3;
const BACKUP_WARNING_MS = 7 * 24 * 60 * 60_000;

export async function workshopDiagnostics(
  root: string = repoRoot(),
  backupStatus: string = defaultSnarkDeployDeps().statusFile,
  at = new Date(),
  diskInfo: (path: string) => Promise<{ bavail: number; bsize: number }> = path => statfs(path),
): Promise<SentinelDiagnostics> {
  const [disk, backup] = await Promise.allSettled([
    diskInfo(root), readFile(backupStatus, "utf8").then(text => JSON.parse(text) as BackupRunStatus),
  ]);
  const freeBytes = disk.status === "fulfilled" && disk.value.bsize > 0 ? disk.value.bavail * disk.value.bsize : NaN;
  const run = backup.status === "fulfilled" ? backup.value : undefined;
  const verifiedAt = Array.isArray(run?.steps) && /^[0-9a-f]{64}$/i.test(run.bundle?.sha256 ?? "")
    ? run.steps.find(step => step.id === "verify" && step.state === "done")?.at : undefined;
  const backupAge = at.getTime() - Date.parse(verifiedAt ?? "");
  return {
    disk: Number.isFinite(freeBytes) && freeBytes >= 0
      ? { state: freeBytes < DISK_WARNING_BYTES ? "warning" : "ok", freeBytes }
      : { state: "unknown" },
    backup: verifiedAt && Number.isFinite(backupAge) && backupAge >= 0
      ? { state: backupAge >= BACKUP_WARNING_MS ? "warning" : "ok", verifiedAt }
      : { state: "unknown" },
  };
}

export function sentinelDataDir(root = repoRoot()): string {
  return join(root, "data", "sentinel");
}

/**
 * Keep-alive for the autonomous apps (Шорёк, Фабрика, Бужа). After a reboot or a crash the
 * Sentinel starts them again through the same path as the Workshop button, so they get their
 * own agent identity. An app the owner deliberately stopped is left alone: it is watched only
 * while running, and gets no restart callback.
 */
export function sentinelTiles(options: {
  tiles?: SentinelTile[];
  intent?: (id: AutonomousAppId) => AutonomousAppIntent;
  start?: (id: AutonomousAppId) => Promise<unknown>;
} = {}): SentinelTile[] {
  const intent = options.intent ?? autonomousAppIntent;
  const start = options.start ?? startAutonomousApp;
  return (options.tiles ?? defaultSentinelTiles()).map(tile => {
    if (!isAutonomousAppId(tile.id)) return tile;
    const id = tile.id;
    if (intent(id) === "stopped") return { ...tile, watch: "when_running" as const, restart: undefined };
    return { ...tile, restart: async () => { await start(id); } };
  });
}

/** One ticket per day at most: the drift between the passport, the repositories and what runs. */
export function passportTicket(result: PassportCheckResult, now: Date): SentinelTicket | undefined {
  const problems = [...result.errors.map(e => `ошибка: ${e}`), ...result.warnings.map(w => `расхождение: ${w}`)];
  if (!problems.length) return undefined;
  return {
    tileId: "passport", label: "Паспорт Мастерской", reason: "passport_drift", status: "застрял",
    failuresInWindow: problems.length, detail: problems.join("; ").slice(0, 2000), createdAt: now.toISOString()
  };
}

/** Runs scripts/passport-check.mjs --git --json; a failing check still reports its JSON. */
export function runPassportCheck(root = repoRoot()): Promise<PassportCheckResult> {
  return new Promise(resolve => {
    execFile(process.execPath, [join(root, "scripts", "passport-check.mjs"), "--git", "--json"],
      { cwd: root, timeout: 60_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        try {
          const parsed = JSON.parse(String(stdout));
          if (!Array.isArray(parsed.errors) || !Array.isArray(parsed.warnings)) throw new Error("Invalid passport report");
          resolve({ version: parsed.version, errors: parsed.errors ?? [], warnings: parsed.warnings ?? [] });
        } catch {
          resolve({ errors: [`passport-check не запустился: ${error?.message ?? "нет вывода"}`], warnings: [] });
        }
      });
  });
}

/**
 * Wires the Sentinel into a running server:
 *  - GET /api/sentinel returns the latest run (or null before the first one);
 *  - every run writes data/sentinel/pulse.json and latest.json;
 *  - tickets ("застрял") are appended to data/sentinel/tickets.jsonl;
 *  - autonomous apps the owner has not stopped are started again when they are down;
 *  - once a day the passport check (D-12) runs and drift becomes a ticket.
 * Disabled with SNARKROUTE_SENTINEL=0.
 */
export function attachSentinel(app: FastifyInstance, options: {
  dataDir?: string; firstRunMs?: number; intervalMs?: number; sentinel?: Sentinel;
  tiles?: () => SentinelTile[]; passportCheck?: () => Promise<PassportCheckResult>; now?: () => Date;
  diagnostics?: () => Promise<SentinelDiagnostics>;
  /** The version this server was launched from; a proven one is remembered for a rollback. */
  source?: () => ReturnType<typeof launchSource>; startedAt?: Date;
  /** E2: hands the pulse to the Workshop clock. Resolves false when that clock is unavailable; then the own timer runs. */
  clock?: (job: { everyMs: number; firstDelayMs: number; run: () => Promise<unknown> }) => Promise<boolean>;
} = {}): { runNow: () => Promise<SentinelRunResult>; latest: () => SentinelRunResult | null } {
  const dir = options.dataDir ?? sentinelDataDir();
  const now = options.now ?? (() => new Date());
  let latest: SentinelRunResult | null = null;
  let lastPassportAt: number | undefined;
  let proven: { versions: KnownGood[]; reason?: string } | undefined;
  const startedAt = options.startedAt ?? new Date(Date.now() - process.uptime() * 1000);
  const write = async (name: string, value: unknown) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), JSON.stringify(value, null, 2), "utf8");
  };
  const appendTicket = async (ticket: SentinelTicket) => {
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, "tickets.jsonl"), JSON.stringify(ticket) + "\n", "utf8")
      .catch(error => app.log.warn({ error }, "sentinel ticket write failed"));
  };
  // Every start the Sentinel makes on its own stays in a journal with the reason; the page shows the latest.
  const actionsFile = join(dir, "actions.jsonl");
  let actions: SentinelAction[] = [];
  void readFile(actionsFile, "utf8").then(text => { actions = [...text.trim().split("\n").slice(-20).flatMap(line => { try { return [JSON.parse(line) as SentinelAction]; } catch { return []; } }), ...actions].slice(-20); }, () => undefined);
  const appendAction = async (action: SentinelAction) => {
    actions = [...actions, action].slice(-20);
    await mkdir(dir, { recursive: true });
    await appendFile(actionsFile, JSON.stringify(action) + "\n", "utf8").catch(error => app.log.warn({ error }, "sentinel action write failed"));
  };
  const sentinel = options.sentinel ?? new Sentinel({ ticketSink: appendTicket, actionSink: appendAction });
  let passportWarning = false;
  const passport = async (): Promise<SentinelTicket | undefined> => {
    const at = now();
    if (lastPassportAt !== undefined && at.getTime() - lastPassportAt < PASSPORT_CHECK_INTERVAL_MS) return undefined;
    const result = await (options.passportCheck ?? runPassportCheck)();
    lastPassportAt = at.getTime();
    await write("passport.json", { checkedAt: at.toISOString(), ...result }).catch(error => app.log.warn({ error }, "sentinel passport write failed"));
    const ticket = passportTicket(result, at);
    passportWarning = !!ticket;
    if (ticket) await appendTicket(ticket);
    return ticket;
  };
  const collect = async () => {
    const [result, diagnostics] = await Promise.all([
      sentinel.runOnce((options.tiles ?? sentinelTiles)()),
      Promise.resolve().then(() => options.diagnostics?.()).catch(error => {
        app.log.warn({ error }, "sentinel diagnostics failed");
        return undefined;
      }),
    ]);
    if (diagnostics) result.diagnostics = diagnostics;
    const drift = await passport().catch(error => {
      passportWarning = true;
      app.log.warn({ error }, "sentinel passport check failed");
      return undefined;
    });
    if (drift) result.tickets = [...result.tickets, drift];
    const issues = diagnostics ? Object.entries(diagnostics).filter(([, item]) => item.state !== "ok").map(([key]) => key)
      : options.diagnostics ? ["diagnostics"] : [];
    if (passportWarning) issues.push("passport");
    if (result.status === "ok" && issues.length) {
      result.status = "degraded";
      result.pulse = { ...result.pulse, status: "ждёт", result: "ждёт", reason: issues.join(", ") };
    }
    proven = await recordKnownGood(dir, result, (options.source ?? launchSource)(), startedAt, now())
      .catch(error => { app.log.warn({ error }, "sentinel known-good write failed"); return proven; });
    latest = result;
    await write("pulse.json", result.pulse).catch(error => app.log.warn({ error }, "sentinel pulse write failed"));
    await write("latest.json", result).catch(error => app.log.warn({ error }, "sentinel latest write failed"));
    return result;
  };

  let pending: Promise<SentinelRunResult> | undefined;
  const runNow = () => pending ??= collect().finally(() => { pending = undefined; });

  app.get("/api/sentinel", async () => ({ ok: true, enabled: process.env.SNARKROUTE_SENTINEL !== "0", latest, actions: [...actions].reverse(),
    knownGood: proven && { current: proven.reason ? null : proven.versions[0] ?? null, reason: proven.reason, versions: proven.versions.slice(0, 3) } }));

  let first: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const ownTimer = () => {
    if (closed) return;
    first = setTimeout(() => {
      void runNow().catch(error => app.log.warn({ error }, "sentinel run failed"));
      interval = setInterval(() => { void runNow().catch(error => app.log.warn({ error }, "sentinel run failed")); },
        options.intervalMs ?? SENTINEL_INTERVAL_MS);
      interval.unref?.();
    }, options.firstRunMs ?? SENTINEL_FIRST_RUN_MS);
    first.unref?.();
  };
  if (process.env.SNARKROUTE_SENTINEL !== "0") {
    // Hooks cannot be added once the server listens, so one hook covers a fallback timer started later.
    app.addHook("onClose", async () => { closed = true; if (first) clearTimeout(first); if (interval) clearInterval(interval); sentinel.stop(); });
    if (!options.clock) ownTimer();
    else void options.clock({ everyMs: options.intervalMs ?? SENTINEL_INTERVAL_MS, firstDelayMs: options.firstRunMs ?? SENTINEL_FIRST_RUN_MS, run: runNow })
      .catch(() => false).then(handed => { if (!handed) { app.log.warn("sentinel: Workshop clock unavailable, own timer"); ownTimer(); } });
  }
  return { runNow, latest: () => latest };
}
