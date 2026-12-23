import type { AdvancedModel, AdvancedTransport } from "./advanced-executors";
import { ApiAgentExecutor } from "./api-executor";
import type { ApiReviewerModel, ApiSpend, ApiTextCall } from "./api-reviewer";

/** Gemini Helium and Hydrogen of the owner's no-billing Google project, as an executor he assigns tasks to himself. */
export const GEMINI_FREE_EXECUTOR = "gemini_free";
const MISSING = "Нужен ключ проекта Google без оплаты: Система → API-ключи → «бесплатный канал».";

export async function geminiFreeModels(): Promise<ApiReviewerModel[]> {
  const { geminiFreeModelsForCatalogV1 } = await import("../providers/gemini-free-catalog");
  return (await geminiFreeModelsForCatalogV1()).map(model => ({ provider: model.provider, providerModelId: model.providerModelId, displayName: model.displayName, family: "gemini", tier: "free" as const,
    contextTokens: Number((model.metadata as { contextLength?: number } | undefined)?.contextLength) || 128_000 }));
}

export const geminiFreeExecutor = (deps: { runText: ApiTextCall; spend: ApiSpend }) =>
  new ApiAgentExecutor("free", { ...deps, models: geminiFreeModels }, { id: GEMINI_FREE_EXECUTOR, label: "Google Gemini · бесплатный канал", missing: MISSING });

/** Both models stay on the list without a key, with the reason: the owner sees what is missing, not an empty list. */
export function geminiFreeTransport(): AdvancedTransport {
  return { executorId: GEMINI_FREE_EXECUTOR, transport: "Google API бесплатного проекта, инструменты рабочей папки", models: async (): Promise<AdvancedModel[]> => {
    const [{ GEMINI_FREE_MODELS, geminiFreeApiKey }, live] = await Promise.all([import("../providers/gemini-free"), geminiFreeModels()]);
    return GEMINI_FREE_MODELS.map(id => {
      const seen = live.find(model => model.providerModelId === id);
      return { id, label: id === "gemini-helium" ? "Gemini Helium (Гелий)" : "Gemini 4 Hydrogen (Гидроген)", description: "бесплатно; Google может использовать запросы для обучения", efforts: [], available: Boolean(seen),
        ...(seen ? {} : { reason: geminiFreeApiKey() ? "проект Google эту модель не показывает или ключ отклонён" : MISSING }) };
    });
  } };
}
