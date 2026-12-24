import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ComponentVersion } from "./workshop-components";
import type { launchSource, versionDiagnostics } from "./workshop-version";

/**
 * «Применить изменения»: one owner command that brings everything running up to the code on disk. It only orders the
 * means that already exist — the package build, the launcher's page publisher, SnarkBridge and application restarts, the
 * launcher restart — and checks after each that it worked. The first failure stops the run and leaves the rest as it was.
 * The server is replaced last, because it executes this plan; the new process finishes the check (resume).
 */
export type ApplyStep = { id: string; label: string; state: "pending" | "running" | "done" | "failed"; detail?: string; startedAt?: string; endedAt?: string };
export type ApplyRun = {
  id: string; /** D-36: started by the Workshop itself. */ by?: "auto"; state: "running" | "waiting_work" | "restarting" | "done" | "failed" | "cancelled"; startedAt: string; finishedAt?: string; reason?: string; steps: ApplyStep[];
  before: { revision?: string; frontendBuild?: string; tasks: string[] };
  expected?: { sourceHash?: string; revision?: string; frontendBuild?: string };
};
export type ApplyPlan = { steps: Array<{ id: string; label: string; why: string }>; manual: Array<{ id: string; label: string; reason: string }>; working: Array<{ id: string; title: string }>; notes: string[] };
type Source = ReturnType<typeof launchSource>;
export type ApplyDeps = {
  dir: string;
  components: () => Promise<{ components: ComponentVersion[] }>;
  own: () => Promise<Awaited<ReturnType<typeof versionDiagnostics>>>;
  /** Sources on disk now, in the same form as the running server's launch stamp. */
  source: () => Promise<Source>;
  launched: () => Source;
  tasks: () => { all: string[]; working: Array<{ id: string; title: string }> };
  hold: (on: boolean) => void;
  build: (step: "packages" | "typecheck" | "interface") => Promise<void>;
  /** Applications this Workshop knows how to restart. Anything else is only named to the owner. */
  restart: Record<string, () => Promise<unknown>>;
  restartServer: (run: ApplyRun) => Promise<unknown>;
  backup?: () => Promise<{ state: string; verifiedAt?: string }>;
  now?: () => number; wait?: (ms: number) => Promise<void>;
};

/** What must be finished before a step begins; everything else keeps the listed order. */
const AFTER: Record<string, string[]> = {
  typecheck: ["packages"], drain: ["typecheck"], interface: ["packages", "typecheck", "drain"], snarkbridge: ["typecheck", "drain"],
  // The applications call SnarkBridge and SnarkRoute; the server itself goes last.
  tove: ["snarkbridge", "interface"], factory: ["snarkbridge", "interface"], buzha: ["snarkbridge", "interface"], dance2music: ["interface"],
  server: ["packages", "typecheck", "drain", "interface", "snarkbridge", "tove", "factory", "buzha", "dance2music"],
};
export function orderSteps(ids: string[]): string[] {
  const left = [...ids], result: string[] = [];
  while (left.length) {
    const at = left.findIndex(id => !(AFTER[id] ?? []).some(before => left.includes(before)));
    if (at < 0) throw new Error("Порядок действий замкнут в круг");
    result.push(...left.splice(at, 1));
  }
  return result;
}

const ACTIVE = new Set<ApplyRun["state"]>(["running", "waiting_work", "restarting"]);
export const DRAIN_LIMIT_MS = 60 * 60_000;
const RESTART_LIMIT_MS = 3 * 60_000;
export class ApplyError extends Error { constructor(readonly code: string, message: string, readonly status = 409) { super(message); } }

export class WorkshopApply {
  private run?: ApplyRun;
  private loaded?: Promise<void>;
  private working?: Promise<void>;
  private cancelled = false;
  constructor(private readonly deps: ApplyDeps) {}

  private now() { return this.deps.now?.() ?? Date.now(); }
  private iso() { return new Date(this.now()).toISOString(); }
  private wait(ms: number) { return this.deps.wait ? this.deps.wait(ms) : new Promise<void>(done => setTimeout(done, ms)); }
  private load() {
    return this.loaded ??= readFile(join(this.deps.dir, "apply.json"), "utf8").then(text => { this.run ??= JSON.parse(text) as ApplyRun; }, () => undefined);
  }
  private async save(event: string, detail?: string) {
    const run = this.run!, temp = join(this.deps.dir, `apply.${randomUUID()}.tmp`);
    await mkdir(this.deps.dir, { recursive: true });
    await writeFile(temp, JSON.stringify(run, null, 2), "utf8"); await rename(temp, join(this.deps.dir, "apply.json"));
    await appendFile(join(this.deps.dir, "apply.jsonl"), `${JSON.stringify({ at: this.iso(), run: run.id, event, ...(detail ? { detail } : {}) })}\n`, "utf8");
  }

  async latest(): Promise<ApplyRun | undefined> { await this.load(); return this.run && structuredClone(this.run); }
  /** For tests and shutdown: the run started by this process. */
  settle() { return this.working ?? Promise.resolve(); }

  async plan(): Promise<ApplyPlan> {
    const [{ components }, own, backup] = await Promise.all([this.deps.components(), this.deps.own(), this.deps.backup?.().catch(() => undefined)]);
    const steps: ApplyPlan["steps"] = [], manual: ApplyPlan["manual"] = [], notes: string[] = [];
    const packages = own.packages.state === "warning", server = own.server.state === "warning" || packages;
    if (packages) steps.push({ id: "packages", label: "Собрать пакеты сервера", why: `Исходники новее сборки: ${own.packages.stale?.join(", ")}` });
    if (server) steps.push({ id: "typecheck", label: "Проверить код сервера", why: "Сервер запускается прямо из исходников, поэтому ошибка нашлась бы только при запуске" },
      { id: "drain", label: "Дождаться текущих поручений", why: "Новые не начнутся, текущие закончат свой этап" });
    if (own.frontend.state === "warning") steps.push({ id: "interface", label: "Собрать и опубликовать интерфейс", why: "Опубликованная страница старше исходников" });
    for (const item of components) {
      if (item.id === "snarkroute") continue;
      if (item.rebuild === "needed") manual.push({ id: item.id, label: item.label, reason: "Сборка старше исходников. Пересобирается в самой программе." });
      if (item.restart !== "needed") continue;
      if (this.deps.restart[item.id]) steps.push({ id: item.id, label: `Перезапустить ${item.label}`, why: item.reason ?? "Код новее запуска" });
      else manual.push({ id: item.id, label: item.label, reason: `${item.reason ?? "Код новее запуска"}. Эту программу Мастерская сама не перезапускает: закрой и открой её.` });
    }
    if (server) steps.push({ id: "server", label: "Перезапустить SnarkRoute", why: own.server.state === "warning" ? "Исходники сервера изменились после запуска" : "Сервер работает на прежней сборке пакетов" });
    for (const [name, state] of [["сервера", own.server.state], ["интерфейса", own.frontend.state], ["пакетов", own.packages.state]] as const) if (state === "unknown") notes.push(`Состояние ${name} определить не удалось, в план оно не вошло.`);
    if (own.server.dirty) notes.push("В исходниках сервера есть незакоммиченные правки: они тоже войдут в работу.");
    if (own.server.branch && own.server.branch !== "main") notes.push(`Открыта ветка ${own.server.branch}, а не main.`);
    if (backup && backup.state !== "ok") notes.push(backup.verifiedAt ? "Последняя проверенная резервная копия старше недели." : "Проверенной резервной копии нет.");
    if (steps.some(step => step.id === "snarkbridge")) notes.push("Чаты, подключённые через SnarkBridge, на минуту потеряют связь.");
    const order = orderSteps(steps.map(step => step.id));
    return { steps: order.map(id => steps.find(step => step.id === id)!), manual, working: this.deps.tasks().working, notes };
  }

  /** `only` leaves the other programs alone: an automatic run may touch SnarkRoute and nothing else. */
  async start({ only, by }: { only?: string[]; by?: "auto" } = {}): Promise<ApplyRun> {
    await this.load();
    if (this.run && ACTIVE.has(this.run.state)) throw new ApplyError("APPLY_RUNNING", "Изменения уже применяются.");
    const plan = await this.plan();
    if (only) plan.steps = plan.steps.filter(step => only.includes(step.id));
    if (!plan.steps.length) throw new ApplyError("NOTHING_TO_APPLY", "Применять нечего: всё запущенное соответствует коду.");
    if (this.run && ACTIVE.has(this.run.state)) throw new ApplyError("APPLY_RUNNING", "Изменения уже применяются.");
    const own = await this.deps.own();
    this.cancelled = false;
    this.run = { id: randomUUID().slice(0, 8), ...(by ? { by } : {}), state: "running", startedAt: this.iso(), steps: plan.steps.map(({ id, label }) => ({ id, label, state: "pending" })),
      before: { revision: this.deps.launched()?.revision, frontendBuild: own.frontend.build, tasks: this.deps.tasks().all } };
    await this.save("started", plan.steps.map(step => step.id).join(" → "));
    this.working = this.execute(this.run);
    return structuredClone(this.run);
  }

  /** Stops before the next step; a step already begun is finished, never cut in the middle. */
  async cancel(): Promise<ApplyRun> {
    await this.load();
    if (!this.run || !["running", "waiting_work"].includes(this.run.state)) throw new ApplyError("NOT_CANCELLABLE", "Останавливать нечего.");
    this.cancelled = true;
    return structuredClone(this.run);
  }

  private async execute(run: ApplyRun): Promise<void> {
    let step: ApplyStep | undefined;
    try {
      for (step of run.steps) {
        if (this.cancelled) return await this.finish(run, "cancelled", "Остановлено тобой. Сделанные шаги остались.");
        step.state = "running"; step.startedAt = this.iso(); run.state = step.id === "drain" ? "waiting_work" : "running";
        await this.save("step", step.id);
        const detail = await this.perform(run, step);
        if (step.id === "server") return; // the next process continues
        if (this.cancelled && step.id === "drain") { step.state = "pending"; return await this.finish(run, "cancelled", "Остановлено тобой. Очередь снова работает."); }
        step.state = "done"; step.endedAt = this.iso(); step.detail = detail;
        await this.save("step_done", [step.id, detail].filter(Boolean).join(": "));
      }
      await this.finish(run, "done");
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 1500);
      if (step) { step.state = "failed"; step.detail = reason; step.endedAt = this.iso(); }
      await this.finish(run, "failed", reason).catch(() => undefined);
    }
  }

  private async finish(run: ApplyRun, state: "done" | "failed" | "cancelled", reason?: string) {
    this.deps.hold(false);
    run.state = state; run.finishedAt = this.iso(); run.reason = reason;
    await this.save(state, reason);
  }

  private async perform(run: ApplyRun, step: ApplyStep): Promise<string | undefined> {
    if (step.id === "drain") return this.drain();
    if (step.id === "packages") {
      await this.deps.build("packages");
      const { packages } = await this.deps.own();
      if (packages.state !== "ok") throw new Error(`После сборки пакеты всё ещё старше исходников: ${packages.stale?.join(", ") ?? "проверить не удалось"}`);
      return `проверено пакетов: ${packages.checked}`;
    }
    if (step.id === "typecheck") { await this.deps.build("typecheck"); return "ошибок нет"; }
    if (step.id === "interface") {
      await this.deps.build("interface");
      const { frontend } = await this.deps.own();
      if (frontend.state !== "ok") throw new Error("Опубликованная страница не соответствует исходникам");
      return `сборка ${frontend.build?.slice(0, 12)}`;
    }
    if (step.id === "server") {
      const [source, own] = await Promise.all([this.deps.source(), this.deps.own()]);
      if (!source) throw new Error("Не удалось прочитать исходники перед перезапуском");
      run.expected = { sourceHash: source.sourceHash, revision: source.revision, frontendBuild: own.frontend.build };
      run.state = "restarting";
      await this.save("restarting", source.revision.slice(0, 12));
      await this.deps.restartServer(run);
      // Normally this process is gone by now. Still being here means that the launcher did not replace it.
      await this.wait(RESTART_LIMIT_MS);
      throw new Error("Лаунчер не перезапустил сервер за три минуты. Работает прежняя версия.");
    }
    await this.deps.restart[step.id]!();
    return this.confirmRestart(step);
  }

  private async drain(): Promise<string> {
    const began = this.now();
    this.deps.hold(true);
    for (;;) {
      const { working } = this.deps.tasks();
      if (!working.length || this.cancelled) return "работающих поручений нет";
      if (this.now() - began >= DRAIN_LIMIT_MS) throw new Error(`За час не закончили работу: ${working.map(task => task.title).slice(0, 5).join(", ")}. Очередь снова работает, ничего не перезапущено.`);
      await this.wait(3000);
    }
  }

  /** A command that returned is not a proof: the process must be new and must not be older than its code. */
  private async confirmRestart(step: ApplyStep): Promise<string> {
    const began = Date.parse(step.startedAt!);
    let last: ComponentVersion | undefined;
    for (const until = this.now() + RESTART_LIMIT_MS; this.now() < until;) {
      last = (await this.deps.components()).components.find(item => item.id === step.id);
      if (last?.process === "running" && last.startedAt && Date.parse(last.startedAt) >= began - 2000 && last.restart !== "needed" && last.api?.state !== "mismatch" && last.api?.state !== "silent")
        return [`запущено ${new Date(last.startedAt).toLocaleTimeString("ru-RU")}`, last.revision && `Git ${last.revision.slice(0, 8)}`, last.api?.state === "ok" && "отвечает"].filter(Boolean).join(", ");
      await this.wait(4000);
    }
    throw new Error(last?.api?.state === "mismatch" ? "Программа запустилась, но её API другой версии" : last?.process === "running" ? "Программа запущена, но не подтвердила новую версию" : "Программа не поднялась после перезапуска");
  }

  /** Called once after a start: did the process that was promised really take over, with the work intact? */
  async resume(): Promise<ApplyRun | undefined> {
    await this.load();
    const run = this.run;
    if (!run || !ACTIVE.has(run.state) || this.working) return run;
    const step = run.steps.find(item => item.state === "running");
    const fail = async (reason: string) => { if (step) { step.state = "failed"; step.detail = reason; step.endedAt = this.iso(); } await this.finish(run, "failed", reason); return run; };
    if (run.state !== "restarting") return fail("Прервано: сервер остановился посреди применения. Можно безопасно начать снова.");
    const launched = this.deps.launched(), own = await this.deps.own(), tasks = new Set(this.deps.tasks().all);
    if (!launched || launched.sourceHash !== run.expected?.sourceHash) return fail("Запустилась не та версия сервера, которая ожидалась.");
    if (own.frontend.state === "warning") return fail("Сервер новый, но опубликованный интерфейс не соответствует исходникам.");
    const lost = run.before.tasks.filter(id => !tasks.has(id));
    if (lost.length) return fail(`После перезапуска не прочитаны поручения: ${lost.slice(0, 5).join(", ")}${lost.length > 5 ? ` и ещё ${lost.length - 5}` : ""}.`);
    if (step) { step.state = "done"; step.endedAt = this.iso(); step.detail = `работает ${launched.revision.slice(0, 8)}, поручения на месте: ${run.before.tasks.length}`; }
    await this.finish(run, "done");
    return run;
  }
}

export type JournalEntry = { at: string; source: "apply" | "restart" | "rollback" | "sentinel"; text: string; ok?: boolean };
const EVENTS: Record<string, string> = { started: "Применение начато", step: "Шаг", step_done: "Шаг выполнен", restarting: "Перезапуск сервера", done: "Применение закончено", failed: "Применение остановлено", cancelled: "Применение отменено", applied: "Откат выполнен" };
/** One reading of the journals the Workshop already keeps; the files stay where they are and are never rewritten. */
export async function workshopJournal(files: { apply: string; rollback: string; restarts: string; tickets: string }, limit = 40): Promise<JournalEntry[]> {
  const read = async (path: string, map: (row: Record<string, string>) => Omit<JournalEntry, "at"> & { at: string }) => (await readFile(path, "utf8").catch(() => "")).split(/\r?\n/).filter(Boolean).slice(-limit)
    .flatMap(line => { try { const entry = map(JSON.parse(line) as Record<string, string>); return Number.isFinite(Date.parse(entry.at)) ? [entry] : []; } catch { return []; } });
  const ok = (event: string | undefined) => event === "failed" || event === "refused" ? false : ["done", "applied", "step_done"].includes(event ?? "") ? true : undefined;
  const rows = await Promise.all([
    read(files.apply, row => ({ at: row.at!, source: "apply", text: [EVENTS[row.event!] ?? row.event, row.detail].filter(Boolean).join(": "), ok: ok(row.event) })),
    read(files.rollback, row => ({ at: row.at!, source: "rollback", text: [row.event === "started" ? "Откат начат" : row.event === "failed" ? "Откат остановлен" : EVENTS[row.event!] ?? row.event, `к ${row.to?.slice(0, 8)}`, row.error].filter(Boolean).join(" · "), ok: ok(row.event) })),
    read(files.restarts, row => ({ at: row.at!, source: "restart", text: `${row.service === "snarkbridge" ? "SnarkBridge" : "SnarkRoute"}: ${row.outcome === "started" ? "перезапуск" : row.outcome === "refused" ? "в перезапуске отказано" : "перезапуск не удался"} · ${row.reason}${row.detail ? ` · ${row.detail}` : ""}`, ok: row.outcome === "started" })),
    read(files.tickets, row => ({ at: row.createdAt!, source: "sentinel", text: `${row.label}: ${row.detail}`, ok: false })),
  ]);
  return rows.flat().sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit).map(entry => ({ ...entry, text: entry.text.slice(0, 400) }));
}
