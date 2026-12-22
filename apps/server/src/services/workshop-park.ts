import { serverDataPath } from "../server-paths";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { errorMessage } from "./errors";

/**
 * «Припарковать» / «Вернуть»: освободить ресурсы на время и вернуть всё как было.
 * В отличие от «Остановить все задачи» ничего не отменяет: задачи агентов ставятся на паузу
 * (состояние и доказательства сохраняются), а набор запущенных сервисов запоминается на диске,
 * чтобы «Вернуть» подняло ровно его. Посторонние процессы не затрагиваются: сервисы гасятся
 * только через собственные обработчики остановки (control.canStop).
 */
export type ParkState = { parkedAt: string; runtimes: string[]; tasks: string[] };
export type ParkItemResult = { id: string; ok: boolean; error?: string; note?: string };
export type ParkTask = { id: string; state: string; pauseRequestedAt?: string };

export type ParkDeps = {
  snapshot: () => Promise<{ runtimes: Array<{ id: string; control: { canStop: boolean } }> }>;
  stopRuntime: (id: string) => Promise<unknown>;
  startRuntime: (id: string) => Promise<unknown>;
  tasks: {
    list: () => ParkTask[];
    pause: (id: string) => Promise<unknown>;
    resume: (id: string) => Promise<unknown>;
  };
  load: () => ParkState | undefined;
  save: (state: ParkState | undefined) => void;
  now: () => string;
};

const TERMINAL = new Set(["failed", "cancelled", "verified"]);

export const parkStatePath = () => serverDataPath("park", "state.json");

export function loadParkState(path = parkStatePath()): ParkState | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ParkState>;
    if (!parsed || typeof parsed.parkedAt !== "string") return undefined;
    const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
    return { parkedAt: parsed.parkedAt, runtimes: strings(parsed.runtimes), tasks: strings(parsed.tasks) };
  } catch { return undefined; }
}

export function saveParkState(state: ParkState | undefined, path = parkStatePath()): void {
  if (!state) { rmSync(path, { force: true }); return; }
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state, null, 2), "utf8");
  renameSync(temporary, path);
}

export function parkStatus(deps: Pick<ParkDeps, "load">) {
  const state = deps.load();
  return { parked: Boolean(state), parkedAt: state?.parkedAt, runtimes: state?.runtimes ?? [], tasks: state?.tasks ?? [] };
}

/** Pause managed tasks first (they stop at a stage boundary), then stop the owned local services. Repeating it merges into the saved set. */
export async function parkWorkshop(deps: ParkDeps) {
  const previous = deps.load();
  const runtimes = new Set(previous?.runtimes ?? []);
  const tasks = new Set(previous?.tasks ?? []);
  const taskResults: ParkItemResult[] = [];
  const runtimeResults: ParkItemResult[] = [];

  for (const task of deps.tasks.list()) {
    if (TERMINAL.has(task.state) || task.state === "paused" || task.pauseRequestedAt) continue;
    try { await deps.tasks.pause(task.id); tasks.add(task.id); taskResults.push({ id: task.id, ok: true }); }
    catch (error) { taskResults.push({ id: task.id, ok: false, error: errorMessage(error) }); }
  }

  for (const target of (await deps.snapshot()).runtimes.filter(runtime => runtime.control.canStop)) {
    try { await deps.stopRuntime(target.id); runtimes.add(target.id); runtimeResults.push({ id: target.id, ok: true }); }
    catch (error) { runtimeResults.push({ id: target.id, ok: false, error: errorMessage(error) }); }
  }

  const state: ParkState = { parkedAt: previous?.parkedAt ?? deps.now(), runtimes: [...runtimes], tasks: [...tasks] };
  if (state.runtimes.length || state.tasks.length) deps.save(state);
  return { ok: true, results: runtimeResults, tasks: taskResults, state };
}

/** Start exactly the saved services (through the normal admission check, never forced), then resume the tasks parked by us. */
export async function unparkWorkshop(deps: ParkDeps) {
  const state = deps.load();
  if (!state) return { ok: true, parked: false, results: [] as ParkItemResult[], tasks: [] as ParkItemResult[] };
  const runtimeResults: ParkItemResult[] = [];
  const taskResults: ParkItemResult[] = [];
  const keepRuntimes: string[] = [];
  const keepTasks: string[] = [];

  for (const id of state.runtimes) {
    try { await deps.startRuntime(id); runtimeResults.push({ id, ok: true }); }
    catch (error) { keepRuntimes.push(id); runtimeResults.push({ id, ok: false, error: errorMessage(error) }); }
  }

  const known = new Map(deps.tasks.list().map(task => [task.id, task]));
  for (const id of state.tasks) {
    const task = known.get(id);
    if (!task || TERMINAL.has(task.state)) { taskResults.push({ id, ok: true, note: "уже завершена, возвращать нечего" }); continue; }
    if (task.state !== "paused") {
      // The pause is requested at a stage boundary: a running executor finishes its stage first.
      if (task.pauseRequestedAt) { keepTasks.push(id); taskResults.push({ id, ok: false, error: "ещё завершает этап; повтори «Вернуть» чуть позже" }); }
      else taskResults.push({ id, ok: true, note: "уже работает" });
      continue;
    }
    try { await deps.tasks.resume(id); taskResults.push({ id, ok: true }); }
    catch (error) { keepTasks.push(id); taskResults.push({ id, ok: false, error: errorMessage(error) }); }
  }

  const remaining = keepRuntimes.length || keepTasks.length ? { ...state, runtimes: keepRuntimes, tasks: keepTasks } : undefined;
  deps.save(remaining);
  return { ok: true, parked: Boolean(remaining), results: runtimeResults, tasks: taskResults };
}
