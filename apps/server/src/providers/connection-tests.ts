import {
  failedProviderConnection,
  unsupportedProviderConnection,
  verifiedProviderConnection,
  type ProviderAdapter,
  type ProviderConnectionTest
} from "@snarkroute/core";
import { createGeminiProviderAdapter } from "@snarkroute/gemini";
import { createGeminiFreeClient, GEMINI_FREE_MODELS } from "./gemini-free";
import { createKieClient, listDocumentedKieModels } from "@snarkroute/kie";

import { createOpenRouterProviderAdapter } from "@snarkroute/openrouter";
import { createPolzaClient } from "@snarkroute/polza";
import { createTripoClient } from "@snarkroute/tripo";
import { createReplicateProviderAdapter } from "@snarkroute/replicate";
import { createExperientialClient } from "./experiential";
import { NVIDIA_NEMOTRON_MODEL, NVIDIA_NIM_BASE_URL } from "./nvidia-nim";
import { validateSeedanceConfiguration } from "./seedance";

export async function testProviderConnection(provider: string): Promise<ProviderConnectionTest> {
  switch (provider.trim().toLowerCase()) {
    case "gemini":
      return testAdapter(createGeminiProviderAdapter());
    // The free channel is checked with its own key only: a missing key is a failure, never a paid-key check.
    case "gemini_free":
      return runLiveTest("Gemini (бесплатный канал)", async () => {
        const models = await createGeminiFreeClient().listModels(AbortSignal.timeout(10_000));
        const found = GEMINI_FREE_MODELS.filter(id => models.some(model => model.name.replace(/^models\//, "") === id));
        if (!found.length) throw new Error(`Проект не видит модели ${GEMINI_FREE_MODELS.join(", ")}.`);
        return verifiedProviderConnection(`Ключ бесплатного проекта Gemini принят; в списке видны: ${found.join(", ")}. Успешный вызов этим не подтверждён.`, { modelCount: models.length });
      });
    case "tripo":
      return runLiveTest("Tripo", async () => {
        const { data } = await createTripoClient().testConnection();
        if (typeof data.balance !== "number") throw new Error("Unexpected Tripo balance response.");
        return verifiedProviderConnection("Tripo API credentials verified without generation.");
      });
    case "replicate":
      return testAdapter(createReplicateProviderAdapter());
    case "openrouter":
      return testAdapter(createOpenRouterProviderAdapter());
    case "experiential":
      return runLiveTest("Experiential Labs", async () => {
        const models = await createExperientialClient().getModels();
        return verifiedProviderConnection("Experiential Labs credentials verified.", { modelCount: models.length });
      });
    case "nvidia":
      return runLiveTest("NVIDIA NIM", async () => {
        const key = process.env.NVIDIA_API_KEY?.trim();
        if (!key) return failedProviderConnection("NVIDIA NIM", new Error("NVIDIA_API_KEY is not configured."));
        const response = await fetch(`${NVIDIA_NIM_BASE_URL}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw new Error(`NVIDIA NIM authorization check failed (HTTP ${response.status}).`);
        return verifiedProviderConnection("NVIDIA NIM API credentials accepted.", { model: NVIDIA_NEMOTRON_MODEL });
      });
    case "segmind":
      return runLiveTest("Segmind", async () => {
        if (!process.env.SEGMIND_API_KEY?.trim()) return failedProviderConnection("Segmind", new Error("SEGMIND_API_KEY is not configured."));
        const response = await fetch("https://api.segmind.com/v1/get-user-credits", { headers: { "x-api-key": process.env.SEGMIND_API_KEY.trim() } });
        if (!response.ok) throw new Error("Segmind authorization failed (HTTP " + response.status + ").");
        return verifiedProviderConnection("Segmind API credentials verified without billable inference.");
      });
    case "kie":
      return runLiveTest("KIE.ai", async () => {
        const credits = await createKieClient().getCredits();
        return verifiedProviderConnection("KIE.ai credentials verified.", { credits, modelCount: listDocumentedKieModels().length });
      });
    case "polza":
      return runLiveTest("Polza", async () => {
        const models = await createPolzaClient().getModels("chat");
        return verifiedProviderConnection("Polza credentials verified.", { modelCount: models.length });
      });
    case "seedance": {
      const configuration = validateSeedanceConfiguration();
      if (!configuration.ok) return failedProviderConnection("Seedance", new Error(configuration.error));
      return {
        ...unsupportedProviderConnection("Live connection test is not implemented for this Seedance backend."),
        details: { seedance: configuration.status }
      };
    }
    case "rutronix":
      return unsupportedProviderConnection("Live connection test is not implemented for RuTronix.");
    case "openai":
      return unsupportedProviderConnection("Live connection test is not implemented for OpenAI.");
    default:
      return unsupportedProviderConnection(`Live connection test is not implemented for provider "${provider}".`);
  }
}

async function testAdapter(adapter: ProviderAdapter): Promise<ProviderConnectionTest> {
  if (!adapter.testConnection) return unsupportedProviderConnection(`Live connection test is not implemented for ${adapter.title}.`);
  return adapter.testConnection();
}

async function runLiveTest(provider: string, test: () => Promise<ProviderConnectionTest>): Promise<ProviderConnectionTest> {
  try {
    return await test();
  } catch (error) {
    return failedProviderConnection(provider, error);
  }
}
