import type { AdvancedModel } from "../agent-ops/advanced-executors";
import { errorMessage } from "./errors";

/** The owner's choice of a subscription model for one kind of work: Tech Radar's analysis, White Rabbit's applications. */
export type SubscriptionProvider = "codex-subscription" | "claude-subscription";
export type SubscriptionPick = { provider: SubscriptionProvider; model: string; effort?: string };
export type SubscriptionModelOptions = Record<SubscriptionProvider, { models: AdvancedModel[]; error?: string }>;

/** The live lists of Codex and Claude; a list that cannot be read is shown with its reason. */
export async function subscriptionModelOptions(): Promise<SubscriptionModelOptions> {
  const { codexTransport, claudeTransport } = await import("../agent-ops/advanced-transports");
  const options = async (transport: ReturnType<typeof codexTransport>) => { try { return { models: await transport.models() }; } catch (error) { return { models: [], error: errorMessage(error).slice(0, 300) }; } };
  const [codex, claude] = await Promise.all([options(codexTransport()), options(claudeTransport())]);
  return { "codex-subscription": codex, "claude-subscription": claude };
}

/** The model and the level must be in the live list. */
export function assertSubscriptionPick(choice: SubscriptionPick, options: SubscriptionModelOptions): void {
  const live = options[choice.provider], model = live.models.find(item => item.id === choice.model);
  if (!model) throw new Error(`Модели ${choice.model} нет в текущем списке ${choice.provider === "codex-subscription" ? "Codex" : "Claude"}${live.error ? ` (${live.error})` : ""}.`);
  if (choice.effort && !model.efforts.includes(choice.effort)) throw new Error(`Уровень ${choice.effort} не поддерживается моделью ${choice.model}: ${model.efforts.join(", ") || "уровней нет"}.`);
}
