import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { agentOpsInstance } from "../../agent-ops";
import { readBrowserPolicy, type BrowserPermission } from "../snarkbridge-policy";
import { BrowserBoundaryError, browserEffectSchema, type BrowserEffect } from "./actions";
import { isChatgptBrowserTask } from "../../agent-ops/chatgpt-shift";

export const acceptorBrowser = Symbol("SnarkBrowser independent check");
export type BrowserCaller = { agentId: string; taskId?: string; token?: string; verification?: typeof acceptorBrowser };

export async function taskAccess(caller: BrowserCaller | undefined, taskId: string | undefined, session?: string) {
  // D-29: a public_only wildcard rule applies only to calls without a saved login session.
  const context = { session: Boolean(session) };
  const ops = await agentOpsInstance();
  if (!ops || !caller || !taskId) throw new BrowserBoundaryError("task_required", "Требуется действующая задача очереди.");
  const signed = caller.token && ops.registry.identityFromToken(caller.token);
  const boundTask = signed ? signed.taskId : caller.taskId;
  if (boundTask !== taskId || (caller.token && !signed)) throw new BrowserBoundaryError("task_required", "Вызов должен принадлежать указанной задаче.");
  const identity = ops.registry.taskAgent(taskId, "SnarkBrowser");
  const task = ops.tasks.requireReadable(taskId, identity);
  const verifying = caller.verification === acceptorBrowser;
  const agent = verifying ? "service:acceptor" : task.chain.agents[0];
  const active = () => task.state === "running" && !task.pauseRequestedAt && !task.cancelRequestedAt
    && (!task.callerExecution || ops.tasks.callerTaskActive(task));
  if (!agent || agent.startsWith("task:") || !verifying && !active() || task.spec.permissions?.network !== true) {
    throw new BrowserBoundaryError("blocked_by_policy", "Задача не выполняется или не имеет сетевого доступа.");
  }
  if (caller.agentId.startsWith("mcp:snarkbridge-") && agent !== caller.agentId) {
    throw new BrowserBoundaryError("blocked_by_policy", "Сеанс SnarkBridge принадлежит другому клиенту.");
  }
  return {
    id: taskId, agent, workdir: task.workdir,
    directBrowser: !verifying && isChatgptBrowserTask(task),
    signal: !verifying && task.callerExecution ? ops.tasks.callerTaskSignal(task) : undefined,
    authorize(url: string, permission: BrowserPermission) {
      let policy: ReturnType<typeof readBrowserPolicy>;
      try {
        if (verifying ? permission !== "read" : !active()) throw new Error();
        policy = readBrowserPolicy();
        if (!policy.allowed(agent, new URL(url), permission, context)) throw new Error();
      } catch { throw new BrowserBoundaryError("blocked_by_policy", "Политика владельца не разрешает этот сайт, путь или действие."); }
      return policy;
    },
    lock(session: string) {
      const key = "browser:" + session;
      if (ops.locks.list().some(lock => lock.key === key && lock.state === "suspect" && !(verifying && lock.ownerTaskId === taskId))) {
        throw new BrowserBoundaryError("account_busy", "Блокировка аккаунта ждёт сверки задачи.");
      }
      if (!ops.locks.tryAcquire([key], { taskId, agentId: agent }).ok) throw new BrowserBoundaryError("account_busy", "Аккаунт занят другой задачей.");
    },
    effect(key: string | undefined, session: string | undefined): BrowserEffect {
      const record = task.spec.effects?.find(effect => effect.key === key);
      const target = browserEffectSchema.safeParse(record?.browser);
      if (!record || record.check.type !== "browser_read" || !target.success || !record.check.text || record.check.session && record.check.session !== session) {
        throw new BrowserBoundaryError("effect_required", "Объявите точное браузерное действие и независимую проверку browser_read в эффекте задачи.");
      }
      if (record.check.session) {
        try {
          if (!readBrowserPolicy().allowed("service:acceptor", new URL(record.check.url), "read")) throw new Error();
        } catch { throw new BrowserBoundaryError("effect_required", "У Приёмщика нет разрешения read для независимой сверки этого сеанса."); }
      }
      return target.data;
    },
    reserve(key: string) { return ops.tasks.effect(taskId, identity, key, "begin"); },
    reconcile(key: string) { return ops.tasks.effect(taskId, identity, key, "reconcile"); },
  };
}

export type BrowserTask = Awaited<ReturnType<typeof taskAccess>>;
type JournalEntry = { at: string; client: string; task: string; session?: string; host: string; action: string; field?: string; length?: number; effect?: string; outcome?: string; status?: number; screenshot?: string; file?: { path: string; sha256: string } };
const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" });
type Rates = { day: string; counts: Record<string, number>; limits: Record<string, number> };

export class BrowserJournal {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly directory: string) {}

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async readRates(): Promise<Rates> {
    const day = dayFormat.format(new Date());
    const raw = await readFile(join(this.directory, "submit-rate.json"), "utf8").catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (raw === undefined) return { day, counts: {}, limits: {} };
    const rates = JSON.parse(raw) as Rates;
    if (!rates.counts || !rates.limits) throw new Error("Повреждён счётчик отправок.");
    return { day, counts: rates.day === day ? rates.counts : {}, limits: rates.limits };
  }

  private async writeRates(rates: Rates) {
    await mkdir(this.directory, { recursive: true });
    const destination = join(this.directory, "submit-rate.json"), temporary = destination + "." + randomUUID() + ".tmp";
    try { await writeFile(temporary, JSON.stringify(rates), { flag: "wx" }); await rename(temporary, destination); }
    finally { await rm(temporary, { force: true }).catch(() => undefined); }
  }

  reserve(task: BrowserTask, key: string, host: string, session?: string) {
    return this.serialize(async () => {
      if (await this.hasManualReservation(task.id)) {
        throw new BrowserBoundaryError("unknown_outcome", "В этой задаче уже зарезервирована ручная отправка. Сначала требуется сверка.");
      }
      const rates = await this.readRates();
      const keys = [`site:${host}`, ...(session ? [`site:${host}:account:${session}`] : [])];
      for (const id of keys) if ((rates.counts[id] ?? 0) >= (rates.limits[id] ?? 20)) throw new BrowserBoundaryError("rate_limit", "Достигнут суточный предел отправок.");
      const receipt = await task.reserve(key);
      if (!receipt.execute) return receipt;
      for (const id of keys) rates.counts[id] = (rates.counts[id] ?? 0) + 1;
      try { await this.writeRates(rates); }
      catch { throw new BrowserBoundaryError("unknown_outcome", "После резервирования не удалось записать счётчик. Требуется сверка."); }
      return receipt;
    });
  }

  private async hasManualReservation(task: string) {
    const raw = await this.actionLog();
    for (const line of raw.split("\n")) {
      if (!line) continue;
      const row: JournalEntry = JSON.parse(line);
      if (row.action === "manual_submit" && row.task === task) return true;
    }
    return false;
  }

  reserveManual(binding: { agent: string; task: string }, host: string) {
    return this.serialize(async () => {
      if (await this.hasManualReservation(binding.task)) return false;
      // Write ahead. A crash between this record and dispatch leaves an unknown
      // attempt, which must never be retried automatically in the same task.
      await this.record({ client: binding.agent, task: binding.task, host, action: "manual_submit", outcome: "reserved" });
      return true;
    });
  }

  limit(host: string, max: number) {
    return this.serialize(async () => {
      const rates = await this.readRates();
      rates.limits["site:" + host] = max;
      await this.writeRates(rates);
    });
  }

  async record(entry: Omit<JournalEntry, "at">) {
    await mkdir(this.directory, { recursive: true });
    await appendFile(join(this.directory, "actions.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", "utf8");
  }

  private actionLog() {
    return readFile(join(this.directory, "actions.jsonl"), "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
  }

  async recent() {
    const raw = await this.actionLog();
    return raw.trim().split("\n").slice(-80).reverse().filter(Boolean).map(line => JSON.parse(line) as JournalEntry);
  }
}
