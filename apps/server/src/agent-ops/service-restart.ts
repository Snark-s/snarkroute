import { serverDataPath } from "../server-paths";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AgentOpsError } from "./tasks";
import { TERMINAL_STATES, type AgentIdentity, type AgentTask } from "./types";

/**
 * D-19 (owner, 13.11.2026): «Хочу дать тебе возможность перезапускать снаркроут и бридж». Agents the owner named may
 * restart SnarkRoute (through the launcher, with the token the launcher gave this server) and SnarkBridge. Every
 * restart is logged with its reason; none starts while a task has an external action in flight (a restart then would
 * leave a send or a publish with an unknown outcome); one per service per 5 minutes, at most 8 a day.
 * The owner may raise the daily limit for named agents until a date (22.12.2026: 24 for the end of stage Ж); it falls back by itself.
 */
export type RestartService = "snarkroute" | "snarkbridge";
export type RaisedLimit = { perDay: number; agents: string[]; until: string };
export type RestartGrant = { allowedAgents: string[]; decision?: string; raisedLimit?: RaisedLimit };
export type RestartEntry = { at: string; service: RestartService; agentId: string; reason: string; outcome: "started" | "refused" | "failed"; detail?: string };

/** The 30-minute SnarkBridge check on the Workshop clock (owner, 02.12.2026). Its restarts are paced by that clock. */
export const BRIDGE_WATCH_ID = "system:snarkbridge-watch";

/** D-36: automatic restarts after merging. Inside the same daily ceiling as the agents. */
export const AUTO_INTEGRATION_ID = "system:auto-integration";

const MIN_INTERVAL_MS = 5 * 60_000, DAILY_LIMIT = 8, RAISED_LIMIT_MAX = 24;

function raisedLimit(value: unknown): RaisedLimit | undefined {
  const raised = value as Partial<RaisedLimit> | undefined;
  if (!raised || !Number.isInteger(raised.perDay) || !Array.isArray(raised.agents) || !Number.isFinite(Date.parse(String(raised.until)))) return undefined;
  return { perDay: Math.min(RAISED_LIMIT_MAX, Math.max(DAILY_LIMIT, raised.perDay!)), agents: raised.agents.filter(id => typeof id === "string"), until: String(raised.until) };
}

export class ServiceRestart {
  constructor(private readonly deps: {
    grantFile: string; journalFile: string;
    tasks: () => AgentTask[];
    restart: Record<RestartService, () => Promise<unknown>>;
    now?: () => number;
  }) {}

  private now() { return this.deps.now?.() ?? Date.now(); }

  async grant(): Promise<RestartGrant> {
    const parsed = await readFile(this.deps.grantFile, "utf8").then(text => JSON.parse(text) as Partial<RestartGrant>).catch(() => undefined);
    const raised = raisedLimit(parsed?.raisedLimit);
    return { ...(raised ? { raisedLimit: raised } : {}), allowedAgents: Array.isArray(parsed?.allowedAgents) ? parsed!.allowedAgents.filter(id => typeof id === "string") : [], ...(parsed?.decision ? { decision: parsed.decision } : {}) };
  }

  private async dailyLimit(agentId: string) {
    const raised = (await this.grant()).raisedLimit;
    return raised && raised.agents.includes(agentId) && this.now() < Date.parse(raised.until) ? raised.perDay : DAILY_LIMIT;
  }

  async journal(limit = 50): Promise<RestartEntry[]> {
    const text = await readFile(this.deps.journalFile, "utf8").catch(() => "");
    return text.split(/\r?\n/).filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as RestartEntry]; } catch { return []; } }).slice(-limit);
  }

  async restart(identity: AgentIdentity, service: RestartService, reason: string) {
    const grant = await this.grant();
    if (identity.kind !== "owner" && !grant.allowedAgents.includes(identity.id))
      throw new AgentOpsError("RESTART_NOT_GRANTED", `Перезапуск служб владелец разрешил только: ${grant.allowedAgents.join(", ") || "никому"} (D-19). Попросите перезапуск у агента из этого списка.`, { agentId: identity.id }, 403);
    return this.perform(identity.id, service, reason, identity.kind !== "owner");
  }

  /**
   * The owner's standing order: the Workshop clock restarts a SnarkBridge that does not answer. It does not spend the
   * agents' daily budget; the journal, the 5-minute interval and the in-flight guard are the same.
   */
  async watchRestart(reason: string) { return this.perform(BRIDGE_WATCH_ID, "snarkbridge", reason, false); }

  /** D-36: the owner's standing permission for the Workshop itself; every guard of an agent's restart applies. */
  async autoRestart(reason: string) { return this.perform(AUTO_INTEGRATION_ID, "snarkroute", reason, true); }
  /** The same pace limits, asked beforehand and without a line in the journal. */
  async autoRefusal(): Promise<string | undefined> {
    const now = this.now(), started = (await this.journal(500)).filter(entry => entry.outcome === "started"), last = started.filter(entry => entry.service === "snarkroute").at(-1);
    if (last && now - Date.parse(last.at) < MIN_INTERVAL_MS) return "после прошлого перезапуска должно пройти 5 минут";
    return started.filter(entry => entry.agentId !== BRIDGE_WATCH_ID && entry.agentId !== "owner" && now - Date.parse(entry.at) < 24 * 3600_000).length >= await this.dailyLimit(AUTO_INTEGRATION_ID) ? "суточный предел перезапусков исчерпан" : undefined;
  }

  private async perform(agentId: string, service: RestartService, reason: string, limited: boolean) {
    const why = String(reason ?? "").trim();
    if (why.length < 5) throw new AgentOpsError("RESTART_REASON_REQUIRED", "Нужна причина перезапуска (она пишется в журнал).", {}, 400);
    const refuse = async (detail: string, code: string) => {
      await this.log({ service, agentId, reason: why, outcome: "refused", detail });
      throw new AgentOpsError(code, detail, {}, 409);
    };
    // Only a live task can be acting right now. A task cancelled or finished earlier keeps its "started" receipt for
    // reconciliation, and a restart cannot change that outcome (13.11.2026: one cancelled on 11.11 blocked every restart).
    const inFlight = this.deps.tasks().filter(task => !TERMINAL_STATES.has(task.state) && task.effects?.some(effect => effect.state === "started"));
    if (inFlight.length) await refuse(`Сейчас выполняется внешнее действие (${inFlight.map(task => task.id).join(", ")}): перезапуск оставил бы его исход неизвестным. Повторите после его завершения.`, "RESTART_EFFECT_IN_FLIGHT");
    const now = this.now(), started = (await this.journal(500)).filter(entry => entry.outcome === "started");
    const last = started.filter(entry => entry.service === service).at(-1);
    if (last && now - Date.parse(last.at) < MIN_INTERVAL_MS) await refuse(`${service} уже перезапускали в ${last.at} (${last.agentId}); следующий перезапуск не раньше чем через 5 минут после предыдущего.`, "RESTART_TOO_SOON");
    const dailyLimit = await this.dailyLimit(agentId);
    // The ceiling guards against an agent in a loop. The owner pressing his own button is neither limited nor counted.
    if (limited && started.filter(entry => entry.agentId !== BRIDGE_WATCH_ID && entry.agentId !== "owner" && now - Date.parse(entry.at) < 24 * 3600_000).length >= dailyLimit) await refuse(`За сутки уже ${dailyLimit} перезапусков: похоже на петлю. Нужна диагностика, а не новый перезапуск.`, "RESTART_DAILY_LIMIT");
    try {
      const result = await this.deps.restart[service]();
      await this.log({ service, agentId, reason: why, outcome: "started" });
      return { ok: true, service, startedAt: new Date(now).toISOString(), result };
    } catch (error) {
      const detail = String(error instanceof Error ? error.message : error).slice(0, 500);
      await this.log({ service, agentId, reason: why, outcome: "failed", detail });
      throw new AgentOpsError("RESTART_FAILED", `Перезапуск ${service} не начался: ${detail}`, {}, 503);
    }
  }

  private async log(entry: Omit<RestartEntry, "at">) {
    await mkdir(dirname(this.deps.journalFile), { recursive: true });
    await appendFile(this.deps.journalFile, `${JSON.stringify({ at: new Date(this.now()).toISOString(), ...entry })}\n`, "utf8");
  }
}

/**
 * Loads the restart path into memory once the server is up. Merged code lands on disk while the old server still runs;
 * a first import() at that moment links new files against old modules and fails, and Node remembers the failure
 * (22.12.2026: after merging dd66b8e3 the restart that had to load it could not start).
 */
export async function preloadRestart(): Promise<void> {
  await Promise.all([import("../services/launcher-restart"), import("../services/snarkbridge-local")]);
}

let shared: ServiceRestart | undefined;
/**
 * The live instance, built on first use. Nothing here runs while agent-ops starts: the first wiring (f9d7684a) built
 * ServiceRestart inside createAgentOps with top-level imports of the launcher and SnarkBridge services, and on the live
 * server every /api/agent-ops request then hung. The route and the MCP tool load this module with import() instead,
 * and the services it restarts are imported only when a restart actually happens.
 */
export function serviceRestart(tasks: () => AgentTask[]): ServiceRestart {
  if (!shared) {
    const directory = process.env.AGENT_OPS_DATA_DIR?.trim() || serverDataPath("agent-ops");
    shared = new ServiceRestart({ grantFile: join(directory, "service-restart.json"), journalFile: join(directory, "service-restart.jsonl"), tasks,
      restart: {
        snarkroute: async () => (await import("../services/launcher-restart")).launcherControlRequest("restart", "POST"),
        snarkbridge: async () => (await import("../services/snarkbridge-local")).restartSnarkBridge()
      } });
  }
  return shared;
}
