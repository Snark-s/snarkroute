import { experientialConfigured } from "../providers/experiential";
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { requireAdmin } from "../auth/adapters";
import { GEMINI_FREE_KEY_ENV, GEMINI_FREE_MODEL } from "../providers/gemini-free";
import { appCapabilities, appMode, deleteEnvValue, isElevenLabsEnabled, isGeminiEnabled, isGeminiFreeEnabled, isKieEnabled, isOpenAiEnabled, isOpenRouterEnabled, isPolzaEnabled, isSegmindEnabled, isReplicateEnabled, isTripoEnabled, isSeedanceEnabled, isWorldLabsEnabled, maskSecret, stringValue, writeEnvValue } from "../services/env";
import { errorMessage } from "../services/errors";
import { openRouterSettingsStatus } from "../providers/openrouter";
import { normalizeSeedanceBackend, seedanceSettingsStatus, SEEDANCE_BACKENDS } from "../providers/seedance";
import { launchSource } from "../services/workshop-version";
const processStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();

export async function registerSettingsRoutes(app: FastifyInstance) {
const backendVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const launch = launchSource();
const health = async () => ({ startedAt: processStartedAt, launchSource: launch, ok: true, app: "snarkroute", service: "snarkroute-server", apiVersion: 1, backendVersion, snarkBrowserLiveVersion: 2, replicateEnabled: isReplicateEnabled(), tripoEnabled: isTripoEnabled(), geminiEnabled: isGeminiEnabled(), openaiEnabled: isOpenAiEnabled(), openrouterEnabled: isOpenRouterEnabled(), polzaEnabled: isPolzaEnabled(), segmindEnabled: isSegmindEnabled(), kieEnabled: isKieEnabled(), elevenlabsEnabled: isElevenLabsEnabled(), seedanceEnabled: isSeedanceEnabled(), worldLabsEnabled: isWorldLabsEnabled() });
app.get("/api/health", health);
app.get("/health", health);

app.get("/api/capabilities", async () => appCapabilities());

app.get("/api/settings", async () => ({
  experiential: { configured: experientialConfigured(), maskedApiKey: experientialConfigured() ? maskSecret(process.env.EXPLABS_API_KEY) : "" },
  replicate: { configured: isReplicateEnabled() },
  tripo: { configured: isTripoEnabled(), maskedApiKey: isTripoEnabled() ? maskSecret(process.env.TRIPO_API_KEY || process.env.TRIPO_API_TOKEN) : "" },
  gemini: { configured: isGeminiEnabled() },
  // Separate free channel (provider gemini_free): only whether its own key exists, never the key or a mask of it.
  geminiFree: { configured: isGeminiFreeEnabled(), model: GEMINI_FREE_MODEL },
  polza: {
    configured: isPolzaEnabled(),
    maskedApiKey: isPolzaEnabled() ? maskSecret(process.env.POLZA_AI_API_KEY) : "",
    apiKeyFingerprint: secretFingerprint(process.env.POLZA_AI_API_KEY)
  },
  kie: { configured: isKieEnabled(), maskedApiKey: isKieEnabled() ? maskSecret(process.env.KIE_API_KEY) : "" },
  segmind: { configured: isSegmindEnabled(), maskedApiKey: isSegmindEnabled() ? maskSecret(process.env.SEGMIND_API_KEY) : "" },
  nvidia: { configured: Boolean(process.env.NVIDIA_API_KEY?.trim()), maskedApiKey: process.env.NVIDIA_API_KEY?.trim() ? maskSecret(process.env.NVIDIA_API_KEY) : "" },
  rutronix: {
    configured: Boolean(process.env.RUTRONIX_API_KEY?.trim()),
    maskedApiKey: process.env.RUTRONIX_API_KEY?.trim() ? maskSecret(process.env.RUTRONIX_API_KEY) : "",
    apiKeyFingerprint: secretFingerprint(process.env.RUTRONIX_API_KEY)
  },
  elevenlabs: { configured: isElevenLabsEnabled(), maskedApiKey: isElevenLabsEnabled() ? maskSecret(process.env.ELEVENLABS_API_KEY) : "" },
  openai: { configured: isOpenAiEnabled(), maskedApiKey: isOpenAiEnabled() ? maskSecret(process.env.OPENAI_API_KEY) : "" },
  worldlabs: { configured: isWorldLabsEnabled(), maskedApiKey: isWorldLabsEnabled() ? maskSecret(process.env.WORLDS_API_KEY) : "" },
  seedance: seedanceSettingsStatus(),
  openrouter: await openRouterSettingsStatus()
}));

app.post<{ Body: { mode?: string } }>("/api/settings/app-mode", async (request, reply) => {
  const mode = normalizeAppModeSetting(request.body?.mode);
  if (!mode) return reply.code(400).send({ error: "Mode must be local or cloud." });
  try {
    if (appMode() === "cloud") await requireAdmin(request);
    await writeEnvValue("APP_MODE", mode);
    process.env.APP_MODE = mode;
    return { ok: true, capabilities: appCapabilities() };
  } catch (error) {
    return reply.code(403).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { seedanceApiKey?: string; seedanceApiBaseUrl?: string; backend?: string } }>("/api/settings/seedance-token", async (request, reply) => {
  const token = request.body?.seedanceApiKey?.trim();
  const backend = normalizeSeedanceBackend(request.body?.backend);
  const baseUrl = stringValue(request.body?.seedanceApiBaseUrl);
  if (request.body?.backend !== undefined && !backend) return reply.code(400).send({ error: "Seedance provider backend is not selected" });
  if (token && !/^[\x21-\x7E]+$/.test(token)) return reply.code(400).send({ error: "Seedance API key is invalid. Paste the real provider key, not masked text or help text." });
  if (!token && !backend && request.body?.seedanceApiBaseUrl === undefined) return reply.code(400).send({ error: "Seedance settings payload is empty." });
  try {
    if (backend) {
      await writeEnvValue("SEEDANCE_PROVIDER_BACKEND", backend);
      process.env.SEEDANCE_PROVIDER_BACKEND = backend;
    }
    if (token) {
      const key = backend ? SEEDANCE_BACKENDS[backend].apiKeyEnvKeys[0] : "SEEDANCE_API_KEY";
      await writeEnvValue(key, token);
      process.env[key] = token;
      process.env.SEEDANCE_API_KEY = token;
    }
    if (request.body?.seedanceApiBaseUrl !== undefined) {
      await writeEnvValue("SEEDANCE_API_BASE_URL", baseUrl ?? "");
      process.env.SEEDANCE_API_BASE_URL = baseUrl ?? "";
    }
    return { ok: true, seedance: seedanceSettingsStatus() };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { polzaAiApiKey?: string } }>("/api/settings/polza-token", async (request, reply) => {
  const token = request.body?.polzaAiApiKey?.trim();
  if (!token) return reply.code(400).send({ error: "POLZA_AI_API_KEY cannot be empty." });
  try {
    await writeEnvValue("POLZA_AI_API_KEY", token);
    process.env.POLZA_AI_API_KEY = token;
    return { ok: true, polza: { configured: true, maskedApiKey: maskSecret(token), apiKeyFingerprint: secretFingerprint(token) } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { segmindApiKey?: string } }>("/api/settings/segmind-token", async (request, reply) => {
  const token = stringValue(request.body?.segmindApiKey);
  if (!token || !/^SG_[a-f0-9]{16}$/i.test(token)) return reply.code(400).send({ error: "Invalid Segmind API key format (expected SG_ plus 16 hexadecimal characters)." });
  try {
    await writeEnvValue("SEGMIND_API_KEY", token);
    process.env.SEGMIND_API_KEY = token;
    return { ok: true, segmind: { configured: true, maskedApiKey: maskSecret(token) } };
  } catch (error) { return reply.code(500).send({ error: errorMessage(error) }); }
});
app.delete("/api/settings/segmind-token", async (_request, reply) => {
  try { await deleteEnvValue("SEGMIND_API_KEY"); delete process.env.SEGMIND_API_KEY; return { ok: true, segmind: { configured: false, maskedApiKey: "" } }; }
  catch (error) { return reply.code(500).send({ error: errorMessage(error) }); }
});

app.post<{ Body: { kieApiKey?: string } }>("/api/settings/kie-token", async (request, reply) => {
  const token = request.body?.kieApiKey?.trim();
  if (!token || !/^[\x21-\x7E]+$/.test(token)) return reply.code(400).send({ error: "KIE_API_KEY cannot be empty or contain whitespace." });
  try {
    await writeEnvValue("KIE_API_KEY", token);
    process.env.KIE_API_KEY = token;
    return { ok: true, kie: { configured: true, maskedApiKey: maskSecret(token) } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.delete("/api/settings/kie-token", async (_request, reply) => {
  try {
    await deleteEnvValue("KIE_API_KEY");
    delete process.env.KIE_API_KEY;
    return { ok: true, kie: { configured: false, maskedApiKey: "" } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { experientialApiKey?: string } }>("/api/settings/experiential-token", async (request, reply) => {
  const token = request.body?.experientialApiKey;
  if (typeof token !== "string" || !/^xpl_[a-f0-9]{40}$/.test(token.trim())) return reply.code(400).send({ error: "Enter a valid Experiential Labs API key (xpl_...)." });
  await writeEnvValue("EXPLABS_API_KEY", token.trim());
  process.env.EXPLABS_API_KEY = token.trim();
  return { ok: true, experiential: { configured: true, maskedApiKey: maskSecret(token) } };
});
app.delete("/api/settings/experiential-token", async () => {
  await deleteEnvValue("EXPLABS_API_KEY");
  delete process.env.EXPLABS_API_KEY;
  return { ok: true, experiential: { configured: false } };
});

app.post<{ Body: { rutronixApiKey?: string } }>("/api/settings/rutronix-token", async (request, reply) => {
  const token = request.body?.rutronixApiKey?.trim();
  if (!token) return reply.code(400).send({ error: "RUTRONIX_API_KEY cannot be empty." });
  try {
    await writeEnvValue("RUTRONIX_API_KEY", token);
    process.env.RUTRONIX_API_KEY = token;
    return { ok: true, rutronix: { configured: true, maskedApiKey: maskSecret(token), apiKeyFingerprint: secretFingerprint(token) } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { elevenLabsApiKey?: string; defaultVoiceId?: string } }>("/api/settings/elevenlabs-token", async (request, reply) => {
  const token = request.body?.elevenLabsApiKey?.trim();
  const defaultVoiceId = stringValue(request.body?.defaultVoiceId);
  if (!token && defaultVoiceId === undefined) return reply.code(400).send({ error: "ElevenLabs settings payload is empty." });
  try {
    if (token) {
      await writeEnvValue("ELEVENLABS_API_KEY", token);
      process.env.ELEVENLABS_API_KEY = token;
    }
    if (defaultVoiceId !== undefined) {
      await writeEnvValue("ELEVENLABS_DEFAULT_VOICE_ID", defaultVoiceId);
      process.env.ELEVENLABS_DEFAULT_VOICE_ID = defaultVoiceId;
    }
    return { ok: true, elevenlabs: { configured: isElevenLabsEnabled(), maskedApiKey: isElevenLabsEnabled() ? maskSecret(process.env.ELEVENLABS_API_KEY) : "" } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { replicateApiToken?: string } }>("/api/settings/replicate-token", async (request, reply) => {
  const token = request.body?.replicateApiToken?.trim();
  if (!token) return reply.code(400).send({ error: "REPLICATE_API_TOKEN cannot be empty." });
  try {
    await writeEnvValue("REPLICATE_API_TOKEN", token);
    process.env.REPLICATE_API_TOKEN = token;
    return { ok: true, replicate: { configured: true } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { tripoApiKey?: string } }>("/api/settings/tripo-token", async (request, reply) => {
  const token = request.body?.tripoApiKey?.trim();
  if (!token || !/^[\x21-\x7E]+$/.test(token)) return reply.code(400).send({ error: "TRIPO_API_KEY cannot be empty or contain whitespace." });
  try {
    await writeEnvValue("TRIPO_API_KEY", token);
    process.env.TRIPO_API_KEY = token;
    return { ok: true, tripo: { configured: true, maskedApiKey: maskSecret(token) } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.delete("/api/settings/tripo-token", async (_request, reply) => {
  try {
    await deleteEnvValue("TRIPO_API_KEY");
    await deleteEnvValue("TRIPO_API_TOKEN");
    delete process.env.TRIPO_API_KEY;
    delete process.env.TRIPO_API_TOKEN;
    return { ok: true, tripo: { configured: false, maskedApiKey: "" } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { geminiApiKey?: string } }>("/api/settings/gemini-token", async (request, reply) => {
  const token = request.body?.geminiApiKey?.trim();
  if (!token) return reply.code(400).send({ error: "GEMINI_API_KEY cannot be empty." });
  try {
    await writeEnvValue("GEMINI_API_KEY", token);
    process.env.GEMINI_API_KEY = token;
    return { ok: true, gemini: { configured: true } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

/**
 * The free Gemini channel's own key: a separate secret, written only to .env, never logged and never returned.
 * It never replaces GEMINI_API_KEY, and the paid provider keeps working exactly as before.
 */
app.post<{ Body: { geminiFreeApiKey?: string } }>("/api/settings/gemini-free-token", async (request, reply) => {
  const token = request.body?.geminiFreeApiKey?.trim();
  if (!token) return reply.code(400).send({ error: `${GEMINI_FREE_KEY_ENV} cannot be empty.` });
  try {
    await writeEnvValue(GEMINI_FREE_KEY_ENV, token);
    process.env[GEMINI_FREE_KEY_ENV] = token;
    const { resetGeminiFreeCatalogCache } = await import("../providers/gemini-free-catalog");
    resetGeminiFreeCatalogCache();
    return { ok: true, geminiFree: { configured: true, model: GEMINI_FREE_MODEL } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { openAiApiKey?: string } }>("/api/settings/openai-token", async (request, reply) => {
  const token = request.body?.openAiApiKey?.trim();
  if (!token) return reply.code(400).send({ error: "OPENAI_API_KEY cannot be empty." });
  try {
    await writeEnvValue("OPENAI_API_KEY", token);
    process.env.OPENAI_API_KEY = token;
    return { ok: true, openai: { configured: true, maskedApiKey: maskSecret(token) } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { worldsApiKey?: string } }>("/api/settings/worldlabs-token", async (request, reply) => {
  const token = request.body?.worldsApiKey?.trim();
  if (!token) return reply.code(400).send({ error: "WORLDS_API_KEY cannot be empty." });
  try {
    await writeEnvValue("WORLDS_API_KEY", token);
    process.env.WORLDS_API_KEY = token;
    return { ok: true, worldlabs: { configured: true, maskedApiKey: maskSecret(token) } };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});

app.post<{ Body: { openRouterApiKey?: string; openRouterProxyUrl?: string; defaultModel?: string; budgetWarningUsd?: number | string | null } }>("/api/settings/openrouter", async (request, reply) => {
  const token = request.body?.openRouterApiKey?.trim();
  const proxyUrl = stringValue(request.body?.openRouterProxyUrl);
  const defaultModel = stringValue(request.body?.defaultModel);
  const budgetWarningUsd = request.body?.budgetWarningUsd;
  try {
    if (token) {
      await writeEnvValue("OPENROUTER_API_KEY", token);
      process.env.OPENROUTER_API_KEY = token;
    }
    if (proxyUrl !== undefined) {
      await writeEnvValue("OPENROUTER_PROXY_URL", proxyUrl);
      process.env.OPENROUTER_PROXY_URL = proxyUrl;
    }
    if (defaultModel !== undefined) {
      await writeEnvValue("OPENROUTER_DEFAULT_MODEL", defaultModel);
      process.env.OPENROUTER_DEFAULT_MODEL = defaultModel;
    }
    if (budgetWarningUsd !== undefined && budgetWarningUsd !== null) {
      await writeEnvValue("OPENROUTER_BUDGET_WARNING_USD", String(budgetWarningUsd));
      process.env.OPENROUTER_BUDGET_WARNING_USD = String(budgetWarningUsd);
    }
    if (!token && proxyUrl === undefined && defaultModel === undefined && budgetWarningUsd === undefined) return reply.code(400).send({ error: "OpenRouter settings payload is empty." });
    return { ok: true, openrouter: await openRouterSettingsStatus() };
  } catch (error) {
    return reply.code(500).send({ error: errorMessage(error) });
  }
});
}

function secretFingerprint(secret: string | undefined): string {
  const value = secret?.trim();
  return value ? createHash("sha256").update(value).digest("hex").slice(0, 12) : "";
}

function normalizeAppModeSetting(value: unknown): "local" | "cloud" | null {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text === "local" || text === "cloud" ? text : null;
}
