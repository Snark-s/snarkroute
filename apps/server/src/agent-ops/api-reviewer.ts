import { estimateTextCostUsd } from "./ladder";
import type { ExecutorAdapter, ExecutorOutcome, ExecutorProbe, ExecutorProfile, ExecutorRunContext, LocalTextModel } from "./executors";

/**
 * D-18 (owner, 13.11.2026): when no subscription is usable, Goldfish reviewers may be API models of the shared catalog.
 * Free ones run at once. A paid one runs only with the provider's weekly limit and a known price: the call is reserved
 * before and settled after (provider-spend), exactly as the ladder's advisers (D-17). Models the owner hid are not offered.
 */
export type ApiReviewerModel = {
  provider: string; providerModelId: string; displayName: string; family: string;
  tier: "free" | "paid"; contextTokens: number;
  /** The provider's per-token price list; without a fresh one a paid model is never called. */
  pricing?: Parameters<typeof estimateTextCostUsd>[0];
};
export type ApiTextCall = (model: LocalTextModel, prompt: string, signal: AbortSignal, options: { title: string; maxTokens: number; allowPaid: boolean }) => Promise<{ ok: boolean; text?: string; error?: string; costUsd?: number }>;
export type ApiSpend = {
  reserve(provider: string, usd: number | undefined, meta: { purpose: string; agentId?: string; taskId?: string }): Promise<{ granted: boolean; id?: string; reason?: string }>;
  settle(id: string, outcome: "spent" | "released", actualUsd?: number): Promise<void>;
};

// Same reason as api-executor.ts: reasoning models return empty text under a 4 000 cap (bench 15.12.2026).
const MAX_OUTPUT_TOKENS = 16_000;

/** Price of one review call; undefined for a paid model without a trustworthy price (then it is not called). */
export function reviewCostUsd(model: ApiReviewerModel, prompt: string): number | undefined {
  return model.tier === "free" ? 0 : estimateTextCostUsd(model.pricing, Math.ceil(prompt.length / 3), MAX_OUTPUT_TOKENS);
}

export class ApiReviewerExecutor implements ExecutorAdapter {
  readonly id: string;
  readonly label: string;
  readonly profile: ExecutorProfile;
  constructor(private readonly model: ApiReviewerModel, private readonly deps: { runText: ApiTextCall; spend: ApiSpend }) {
    this.id = `api:${model.provider}:${model.providerModelId}`;
    this.label = `${model.displayName} · API (${model.tier === "free" ? "бесплатно" : "платно, недельный лимит"})`;
    this.profile = { kinds: ["analysis"], editsFiles: false, shell: false, maxContextTokens: model.contextTokens, quality: "high", pause: "none", costTier: "subscription", order: 50 };
  }

  async probe(): Promise<ExecutorProbe> {
    return { installed: true, authenticated: true, checkedAt: new Date().toISOString(), source: "shared model catalog (D-18)", model: this.model.providerModelId, maxContextTokens: this.model.contextTokens, detail: this.label };
  }

  resourceRequest(): ReturnType<ExecutorAdapter["resourceRequest"]> { return { class: "light", cpuSlots: 1, ramMiB: 128 }; }

  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    const paid = this.model.tier === "paid";
    let reservation: string | undefined;
    if (paid) {
      const usd = reviewCostUsd(this.model, context.prompt);
      const reserved = await this.deps.spend.reserve(this.model.provider, usd, { purpose: `API-рецензент ${this.model.displayName} (D-18, D-20)`, agentId: context.task.agentId, taskId: context.task.id });
      // A refused reservation is a wait for money or price, not a verdict on the model.
      if (!reserved.granted) return { ok: false, failureClass: "model_unavailable", message: reserved.reason ?? "резерв недельного лимита не выдан" };
      reservation = reserved.id;
    }
    const target: LocalTextModel = { provider: this.model.provider, providerModelId: this.model.providerModelId, displayName: this.model.displayName, runtimeId: "", contextTokens: this.model.contextTokens };
    try {
      const result = await this.deps.runText(target, `${context.brief}\n\n${context.prompt}`, context.signal, { title: `API-рецензент · ${context.task.id}`, maxTokens: MAX_OUTPUT_TOKENS, allowPaid: paid });
      if (reservation) await this.deps.spend.settle(reservation, result.ok ? "spent" : "released", result.costUsd);
      if (!result.ok || !result.text?.trim()) return { ok: false, failureClass: /quota|лимит|429|rate/i.test(result.error ?? "") ? "rate_limited" : "process", message: result.error ?? "пустой ответ API-модели", model: this.model.providerModelId, provider: this.model.provider };
      return { ok: true, message: "ответ API-рецензента", summary: result.text, model: this.model.providerModelId, provider: this.model.provider };
    } catch (error) {
      // The call may have reached the provider: keep the estimate as spent rather than under-count.
      if (reservation) await this.deps.spend.settle(reservation, "spent");
      return { ok: false, failureClass: "process", message: String(error instanceof Error ? error.message : error).slice(0, 500), model: this.model.providerModelId, provider: this.model.provider };
    }
  }
}
