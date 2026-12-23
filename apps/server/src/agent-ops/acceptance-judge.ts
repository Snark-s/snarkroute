import type { AdvancedModel, AdvancedTransport } from "./advanced-executors";
import type { AgentOpsStore } from "./store";
import type { AgentTask } from "./types";
import { modelFamily } from "./goldfish";

/** D-32: the owner chooses who judges finished work. The Acceptor, its queue and its evidence stay the same. */
export const JUDGE_EXECUTORS = ["claude_code", "codex_cli", "gemini_free"] as const;
export type JudgeExecutor = typeof JUDGE_EXECUTORS[number];
export type JudgePick = { executor: JudgeExecutor; model: string; effort?: string };
/** main: null — the Acceptor chooses by itself, as before. whenBusy: what to do while the chosen judges are closed. */
export type JudgeSettings = { main: JudgePick | null; reserve: JudgePick | null; whenBusy: "auto" | "wait" };
export type JudgeOptions = Record<JudgeExecutor, { models: AdvancedModel[]; error?: string }>;
export const JUDGE_DEFAULT: JudgeSettings = { main: { executor: "claude_code", model: "opus" }, reserve: null, whenBusy: "auto" };
const STATE = "acceptance-judge";

const same = (a: JudgePick | null, b: JudgePick | null) => Boolean(a && b && a.executor === b.executor && a.model === b.model);

/** The reserve goes first when the main judge would be judging the work of its own family. */
export function judgeOrder(settings: JudgeSettings, task: Pick<AgentTask, "attempts">): JudgePick[] {
  const { main, reserve } = settings;
  if (!main) return [];
  if (!reserve) return [main];
  const worker = task.attempts.at(-1), family = worker && worker.executor !== "external" ? modelFamily(worker.executor, worker.model) : undefined;
  const own = (pick: JudgePick) => modelFamily(pick.executor, pick.model) === family;
  return family && own(main) && !own(reserve) ? [reserve, main] : [main, reserve];
}

export class AcceptanceJudge {
  constructor(private readonly store: Pick<AgentOpsStore, "readState" | "writeState">, private readonly transports: () => Promise<AdvancedTransport[]>) {}

  async settings(): Promise<JudgeSettings> {
    const saved = await this.store.readState<Partial<JudgeSettings>>(STATE, {});
    if (saved.main === undefined) return structuredClone(JUDGE_DEFAULT);
    const known = (pick?: JudgePick | null) => pick && JUDGE_EXECUTORS.includes(pick.executor) && pick.model ? pick : null;
    return { main: known(saved.main), reserve: known(saved.reserve), whenBusy: saved.whenBusy === "wait" ? "wait" : "auto" };
  }

  async options(): Promise<JudgeOptions> {
    const transports = await this.transports();
    const lists = await Promise.all(JUDGE_EXECUTORS.map(async id => {
      const transport = transports.find(item => item.executorId === id);
      if (!transport) return [id, { models: [], error: "не подключён" }] as const;
      try { return [id, { models: await transport.models() }] as const; }
      catch (error) { return [id, { models: [], error: String(error instanceof Error ? error.message : error).slice(0, 300) }] as const; }
    }));
    return Object.fromEntries(lists) as JudgeOptions;
  }

  /** A new choice must be in the live list; one already saved may stay while its list cannot be read. */
  async set(next: JudgeSettings): Promise<JudgeSettings> {
    if (!next.main && next.reserve) throw new Error("Запасной судья нужен только вместе с основным.");
    if (same(next.main, next.reserve)) throw new Error("Основной и запасной судья — одна и та же модель. Выбери разных.");
    const before = await this.settings(), options = await this.options();
    for (const pick of [next.main, next.reserve]) {
      if (!pick) continue;
      const kept = [before.main, before.reserve].some(old => same(old, pick) && old!.effort === pick.effort);
      const list = options[pick.executor], model = list.models.find(item => item.id === pick.model);
      if (!model) { if (kept) continue; throw new Error(`Модели ${pick.model} нет в текущем списке${list.error ? ` (${list.error})` : ""}.`); }
      if (!model.available && !kept) throw new Error(`${model.label} сейчас выбрать нельзя: ${model.reason ?? "недоступна"}`);
      if (pick.effort && !model.efforts.includes(pick.effort)) throw new Error(`Уровень ${pick.effort} не поддерживается моделью ${model.label}: ${model.efforts.join(", ") || "уровней нет"}.`);
    }
    await this.store.writeState(STATE, { ...next, updatedAt: new Date().toISOString() });
    return this.settings();
  }
}
