import type { AgentTask } from "./types";

/**
 * D-17: the escalation ladder. A task that is not accepted does not repeat the same way (D-03); each new
 * approach opens the next rung:
 *
 *   1 tool      the cheapest suitable executor, with matching Workshop tools named in its prompt;
 *   2 stronger  another, stronger executor (the subscriptions);
 *   3 council   several models of different families read the attempt journal and advise a new way;
 *   4 top       the strongest available model takes the task with that advice.
 *
 * Models for the council and the top rung come from the existing semantic model selection over the shared
 * catalog — no second catalog. Subscriptions run inside the quota ledger's limits. Paid API models are used only
 * on rungs 3–4, only when no subscription is usable, and only inside the provider's weekly limit (provider-spend).
 */
export type LadderRung = "tool" | "stronger" | "council" | "top";
export const LADDER: readonly LadderRung[] = ["tool", "stronger", "council", "top"];
export const DEFAULT_MAX_STRATEGIES = LADDER.length;
export const RUNG_LABEL: Record<LadderRung, string> = {
  tool: "инструмент и самый дешёвый подходящий исполнитель", stronger: "более сильный исполнитель",
  council: "консилиум моделей разных семейств", top: "самая сильная доступная модель"
};
/** Rung of the approach a task is on: rotations 0 → tool … 3+ → top. */
export function ladderRung(rotations: number | undefined): LadderRung {
  return LADDER[Math.min(LADDER.length - 1, Math.max(0, Math.trunc(rotations ?? 0)))];
}

export type AdvisorTier = "subscription" | "free" | "paid";
export type AdvisorModel = { provider: string; providerModelId: string; displayName: string; tier: AdvisorTier; family: string; estimateUsd?: number };
export type AdvisorCall = (model: AdvisorModel, prompt: string, options: { allowPaid: boolean; title: string; maxTokens: number }) => Promise<{ ok: boolean; text?: string; error?: string; costUsd?: number }>;
export type CouncilMember = { model: string; provider: string; tier: AdvisorTier; family: string; ok: boolean; reason?: string; usd?: number };
export type CouncilAdvice = { mode: "council" | "top"; at: string; members: CouncilMember[]; text: string };

/**
 * Who advises. Candidates arrive ranked by the model selector. Subscriptions must be usable now; a paid model is
 * taken only when no subscription candidate is usable. Families do not repeat, so advisers share fewer blind spots.
 */
export function chooseAdvisors(candidates: AdvisorModel[], options: { size: number; subscriptionUsable: (provider: string) => boolean }): { chosen: AdvisorModel[]; skipped: CouncilMember[] } {
  const skipped: CouncilMember[] = [];
  const skip = (model: AdvisorModel, reason: string) => { skipped.push({ model: model.displayName, provider: model.provider, tier: model.tier, family: model.family, ok: false, reason }); };
  const anySubscription = candidates.some(model => model.tier === "subscription" && options.subscriptionUsable(model.provider));
  const chosen: AdvisorModel[] = [], families = new Set<string>();
  for (const model of candidates) {
    if (chosen.length >= options.size) break;
    if (model.tier === "subscription" && !options.subscriptionUsable(model.provider)) { skip(model, "подписка сейчас недоступна по журналу квот"); continue; }
    if (model.tier === "paid" && anySubscription) { skip(model, "платный API не нужен: доступна подписка"); continue; }
    if (families.has(model.family)) continue;
    families.add(model.family); chosen.push(model);
  }
  return { chosen, skipped };
}

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;

/** What an adviser sees: the goal, the acceptance conditions and why every earlier attempt was not accepted. */
export function councilPrompt(task: AgentTask, why: string, mode: "council" | "top"): string {
  const attempts = task.attempts.filter(attempt => attempt.executor !== "external").slice(-8).map(attempt =>
    `- попытка ${attempt.n}, ${attempt.executor}${attempt.model ? ` (${attempt.model})` : ""}, способ ${attempt.strategy ?? "original"}: ${attempt.outcome ?? "нет исхода"}${attempt.failureClass ? `, ${attempt.failureClass}` : ""}${attempt.error ? ` — ${clip(attempt.error, 300)}` : ""}`);
  const reviews = (task.reviews ?? []).slice(-3).map(review => `- попытка ${review.attempt}: ${review.decision} — ${clip(review.reason, 400)}`);
  return [
    mode === "top" ? "Ты самая сильная модель, к которой обратились после неудачи остальных." : "Ты участник консилиума: несколько моделей разных семейств независимо разбирают одну неудачу.",
    "Задачу выполняет другой исполнитель; у тебя нет его файлов и инструментов. Не выполняй задачу, а скажи, как её выполнить.",
    `\nЦЕЛЬ:\n${clip(task.spec.goal, 3000)}`,
    task.spec.acceptance?.length ? `\nУСЛОВИЯ ПРИЁМКИ:\n${task.spec.acceptance.map(item => `- ${clip(item, 300)}`).join("\n")}` : "",
    task.spec.constraints?.length ? `\nОГРАНИЧЕНИЯ:\n${task.spec.constraints.map(item => `- ${clip(item, 300)}`).join("\n")}` : "",
    attempts.length ? `\nЖУРНАЛ ПОПЫТОК:\n${attempts.join("\n")}` : "",
    reviews.length ? `\nПОСЛЕДНИЕ РЕШЕНИЯ ПРИЁМЩИКА:\n${reviews.join("\n")}` : "",
    `\nПОЧЕМУ ПРЕЖНИЙ СПОСОБ ЗАКРЫТ: ${clip(why, 800)}`,
    "\nОтветь по-русски, до 300 слов, тремя пунктами: 1) настоящая причина неудачи; 2) другой способ, инструмент или порядок действий; 3) первые конкретные шаги и как проверить результат. Не повторяй уже испробованное. Не предлагай обратиться к владельцу, если дело не в деньгах, его решении, внешнем барьере или сведениях, которых нельзя добыть."
  ].filter(Boolean).join("\n");
}

export class CouncilService {
  constructor(private readonly deps: {
    /** Ranked advisers from the shared model catalog through the semantic selector. */
    candidates: (task: AgentTask, mode: "council" | "top") => Promise<AdvisorModel[]>;
    runText: AdvisorCall;
    spend: { reserve(provider: string, usd: number | undefined, meta: { purpose: string; agentId?: string; taskId?: string }): Promise<{ granted: boolean; id?: string; reason?: string }>; settle(id: string, outcome: "spent" | "released", actualUsd?: number): Promise<void> };
    subscriptionUsable: (provider: string) => boolean;
    now?: () => number;
  }) {}

  /** Never throws: no advisers or every call failed returns an advice with no text, and the task simply moves on. */
  async advise(task: AgentTask, why: string, mode: "council" | "top"): Promise<CouncilAdvice> {
    const at = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    let candidates: AdvisorModel[] = [];
    try { candidates = await this.deps.candidates(task, mode); } catch { /* an unreadable catalog means no advisers */ }
    const { chosen, skipped } = chooseAdvisors(candidates, { size: mode === "top" ? 1 : 3, subscriptionUsable: this.deps.subscriptionUsable });
    const prompt = councilPrompt(task, why, mode);
    const answers = await Promise.all(chosen.map(async (model): Promise<CouncilMember & { text?: string }> => {
      const base = { model: model.displayName, provider: model.provider, tier: model.tier, family: model.family };
      let reservation: string | undefined;
      if (model.tier === "paid") {
        const reserved = await this.deps.spend.reserve(model.provider, model.estimateUsd, { purpose: `Лестница, ${mode === "top" ? "верхняя ступень" : "консилиум"}: ${model.displayName}`, agentId: task.agentId, taskId: task.id });
        if (!reserved.granted) return { ...base, ok: false, reason: reserved.reason };
        reservation = reserved.id;
      }
      try {
        const result = await this.deps.runText(model, prompt, { allowPaid: model.tier === "paid", title: `Лестница · ${mode === "top" ? "верхняя ступень" : "консилиум"} · ${task.id}`, maxTokens: 8000 }); // 1200 left reasoning advisors with no text (15.12.2026)
        if (reservation) await this.deps.spend.settle(reservation, result.ok ? "spent" : "released", result.costUsd);
        if (!result.ok || !result.text?.trim()) return { ...base, ok: false, reason: clip(result.error ?? "пустой ответ", 300) };
        return { ...base, ok: true, text: result.text.trim(), ...(model.tier === "paid" ? { usd: result.costUsd ?? model.estimateUsd } : {}) };
      } catch (error) {
        // The call may have reached the provider: keep the estimate as spent rather than under-count.
        if (reservation) await this.deps.spend.settle(reservation, "spent");
        return { ...base, ok: false, reason: clip(error instanceof Error ? error.message : String(error), 300) };
      }
    }));
    const heard = answers.filter(answer => answer.ok && answer.text);
    const title = mode === "top" ? "Разбор самой сильной доступной модели" : `Консилиум (${heard.length} из ${chosen.length}: ${heard.map(answer => answer.model).join(", ")})`;
    const text = heard.length ? `${title}. Это советы, а не указания: условия приёмки прежние.\n${heard.map(answer => `[${answer.model}] ${clip(answer.text!, 1800)}`).join("\n")}` : "";
    return { mode, at, members: [...answers.map(({ text: _text, ...member }) => member), ...skipped], text };
  }
}

/** Price of one text call in USD from a per-token price list; undefined when the list cannot be trusted. */
export function estimateTextCostUsd(pricing: { status?: string; currency?: string; unit?: string; pricing?: Record<string, unknown> } | undefined, promptTokens: number, maxTokens: number, rubPerUsd = 100): number | undefined {
  if (!pricing || pricing.status !== "fresh" || pricing.unit !== "token" || !pricing.pricing) return undefined;
  const currency = (pricing.currency ?? "USD").toUpperCase();
  if (currency !== "USD" && currency !== "RUB") return undefined;
  const price = (key: string) => { const value = pricing.pricing![key]; const parsed = typeof value === "string" && value.trim() ? Number(value) : value; return typeof parsed === "number" && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined; };
  const prompt = price("prompt"), completion = price("completion");
  if (prompt === undefined || completion === undefined) return undefined;
  const total = prompt * promptTokens + completion * maxTokens + (price("request") ?? 0);
  if (!(total > 0)) return undefined;
  return Math.round((currency === "RUB" ? total / rubPerUsd : total) * 1e6) / 1e6;
}
