import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createGeminiClient, createGeminiLlmNodeRunner, createNanoBanana2NodeRunner, estimateGeminiPricingQuote, readLocalGeminiPricingConfig } from "@snarkroute/gemini";
import { agentOpsInstance } from "../agent-ops";
import { AgentOpsError } from "../agent-ops/tasks";
import { guardProviderRunner } from "../execution/model-gateway-runners";
import { geminiAdapterSupport, geminiImagePrices, geminiModelsForCatalogV1 } from "../providers/gemini-catalog";
import { geminiFreeGenerateText, GEMINI_FREE_PROVIDER } from "../providers/gemini-free";
import { geminiFreeModelsForCatalogV1 } from "../providers/gemini-free-catalog";
import { recordModelProviderFailure } from "../services/model-routing-policy";
import { serverDataPath } from "../server-paths";
import { resolveHttpIdentity } from "./agent-ops";
import { isLoopbackAddress, isLoopbackHost } from "./after-effects";
import {
  classifyGeminiModels,
  estimateGeminiTextUsd,
  geminiAttachmentTokens,
  geminiChatPrompt,
  geminiBudgetUnavailable,
  geminiBudgetView,
  geminiFreeChannelState,
  geminiKeySeparation,
  geminiSpendDecision,
  GEMINI_FREE_KEY_ENV,
  GEMINI_MODALITIES,
  GEMINI_PAID_CONFIRM,
  GEMINI_PAID_KEY_ENV,
  redactGeminiSecrets,
  resolveGeminiChannelKey,
  unknownGeminiPrice,
  validateGeminiChat,
  validateGeminiImage,
  type GeminiAttachment,
  type GeminiBudgetView,
  type GeminiChannel,
  type GeminiPriceView
} from "./gemini-workshop-policy";

const PROVIDER = "gemini";
const OUTPUT_DIRECTORY = serverDataPath("gemini-panel");
const GOOGLE_ONE_NOTE = "Подписка Google AI Pro или Ultra даёт кредиты Google Cloud каждый месяц (Pro 10 $, Ultra 40 или 100 $). Ими оплачивается и Gemini API, если кредиты получены на тот же billing-аккаунт, что у платного ключа; при предоплате баланс должен быть выше нуля. Остаток кредитов панель не видит: API его не отдаёт.";
/** Successful live calls of this server process. Restart clears it; no second journal is created. */
const verifiedModels = new Map<string, string>();
/** One paid provider call at a time, so a double click cannot reserve the weekly budget twice. */
let busy = false;

async function authorized(request: FastifyRequest): Promise<boolean> {
  if (request.method !== "GET" && request.method !== "POST") return false;
  if (!isLoopbackAddress(request.ip) || !isLoopbackHost(request.hostname)) return false;
  if (request.headers.origin) {
    try {
      const url = new URL(request.headers.origin);
      if (url.protocol !== "http:" || !isLoopbackHost(url.hostname)) return false;
    } catch { return false; }
  }
  try {
    const ops = await agentOpsInstance();
    return !!ops && resolveHttpIdentity(ops, request).kind === "owner";
  } catch (error) {
    if (error instanceof AgentOpsError) return false;
    return false;
  }
}

function secrets(): string[] {
  return [process.env[GEMINI_PAID_KEY_ENV], process.env[GEMINI_FREE_KEY_ENV]].filter((value): value is string => Boolean(value));
}

function safeError(error: unknown): string {
  return redactGeminiSecrets(error instanceof Error ? error.message : String(error), secrets());
}

type BudgetSource = { providerSpend: { status(providers: string[]): Promise<{ weekStart: string; providers: readonly { provider: string; limit: unknown; limitUsd: number; spentUsd: number; reservedUsd: number; remainingUsd: number }[] }> } };

/**
 * The weekly envelope of the existing provider ledger. When agent-ops is still starting or closing the
 * panel must still answer: an unreadable envelope is reported as unknown and keeps paid calls blocked,
 * instead of failing the whole status route and leaving the owner with a blank page.
 */
export async function geminiBudgetFrom(load: () => Promise<BudgetSource | null>): Promise<GeminiBudgetView> {
  try {
    const ops = await load();
    if (!ops) return geminiBudgetUnavailable("служба задач Мастерской ещё не подключена");
    return geminiBudgetView(await ops.providerSpend.status([PROVIDER]));
  } catch (error) {
    return geminiBudgetUnavailable(safeError(error));
  }
}

async function geminiBudget(): Promise<GeminiBudgetView> {
  return geminiBudgetFrom(agentOpsInstance as () => Promise<BudgetSource | null>);
}

/** The models the free project sees right now. A listing that cannot be read switches the choice off. */
export async function freeChannelFrom(load: () => Promise<Array<{ providerModelId: string; displayName?: string }>>) {
  const models = await load().catch(() => []);
  return geminiFreeChannelState(models.map(model => ({ id: model.providerModelId, displayName: model.displayName ?? model.providerModelId })), process.env);
}

async function freeChannel() { return freeChannelFrom(geminiFreeModelsForCatalogV1); }

/**
 * Text price: the normalized catalog carries the Standard tier verified against Google's own price page.
 * `usd` is the estimate of one concrete request and stays null in the model list — the confirmed tariff
 * itself is always reported in `rate`, so an empty estimate is never read as «цена неизвестна».
 */
export function textPriceView(pricing: { prompt: number; completion: number } | undefined, support: ReturnType<typeof geminiAdapterSupport>, usd: number | null): GeminiPriceView {
  if (!pricing) return unknownGeminiPrice("Для этой модели нет подтверждённой цены текста.");
  const fresh = Date.now() < Date.parse(support.priceExpiresAt);
  if (!fresh) return unknownGeminiPrice(`Проверенная цена истекла ${support.priceExpiresAt}: нужна новая сверка с прайс-листом Google.`);
  return {
    status: "confirmed_official",
    rate: { kind: "tokens", promptUsdPerMTok: Number((pricing.prompt * 1e6).toFixed(6)), completionUsdPerMTok: Number((pricing.completion * 1e6).toFixed(6)) },
    estimatedUsd: usd,
    currency: "USD",
    note: `Paid Standard: ${(pricing.prompt * 1e6).toFixed(2)} $ за 1 млн входных и ${(pricing.completion * 1e6).toFixed(2)} $ за 1 млн выходных токенов, сверено ${support.priceCheckedAt.slice(0, 10)}, действительно до ${support.priceExpiresAt.slice(0, 10)}.`,
    source: support.priceSourceUrl,
    checkedAt: support.priceCheckedAt,
    expiresAt: support.priceExpiresAt
  };
}

/** Room for the words and thinking a drawing model adds to the picture; reserved, never hidden. */
const IMAGE_TEXT_TOKENS = 2000;
/**
 * Image price: Google's own page by picture size; without it only the owner's local manual price, labelled as such.
 * With a request the estimate covers the picture, the prompt, the attached images and the model's own text.
 */
export async function imagePriceView(model: string, config?: Awaited<ReturnType<typeof readLocalGeminiPricingConfig>>, request?: { prompt: string; attachments: unknown[]; imageSize?: string }): Promise<GeminiPriceView> {
  const official = geminiImagePrices(), price = official.models[model];
  if (price && Date.now() < Date.parse(official.expiresAt)) {
    const size = (request?.imageSize ?? "1K") as "1K" | "2K" | "4K", perImage = price.perImage[size];
    if (perImage === undefined) return unknownGeminiPrice(`Модель ${model} не делает картинки ${size}: доступно ${Object.keys(price.perImage).join(", ")}.`);
    const estimate = request ? perImage + estimateGeminiTextUsd({ prompt: price.input, completion: price.output }, { promptChars: request.prompt.length, imageCount: 0, maxOutputTokens: IMAGE_TEXT_TOKENS }) + request.attachments.length * price.inputImageTokens * price.input : null;
    return {
      status: "confirmed_official", rate: { kind: "image", perImageUsd: price.perImage["1K"]!, sizes: price.perImage }, estimatedUsd: estimate === null ? null : Number(estimate.toFixed(6)), currency: "USD",
      note: `Paid Standard за картинку: ${Object.entries(price.perImage).map(([name, usd]) => `${name} ${usd} $`).join(", ")}; сверено ${official.checkedAt.slice(0, 10)}, действительно до ${official.expiresAt.slice(0, 10)}. Оценка с запасом на текст запроса и рассуждения модели.`,
      source: official.source, checkedAt: official.checkedAt, expiresAt: official.expiresAt
    };
  }
  const localPricingConfig = config ?? await readLocalGeminiPricingConfig();
  const quote = estimateGeminiPricingQuote({
    provider: PROVIDER,
    providerModel: model,
    capability: "image.generate",
    params: { localPricingConfig },
    inputMetadata: {}
  });
  if (quote.confidence === "unknown" || quote.estimatedCost === null) {
    return unknownGeminiPrice("На странице цен Google этой модели нет или сверка устарела; ручная цена не задана (data/model-pricing/gemini.json).");
  }
  return {
    status: "owner_confirmed",
    rate: { kind: "image", perImageUsd: quote.estimatedCost },
    estimatedUsd: quote.estimatedCost,
    currency: quote.currency ?? "USD",
    note: "Локальная ручная цена владельца, официально не перепроверена; действует, пока свежа по существующему правилу TTL.",
    source: "data/model-pricing/gemini.json",
    checkedAt: quote.pricingUpdatedAt ?? null,
    expiresAt: quote.pricingExpiresAt ?? null
  };
}

/**
 * The one place that turns a concrete chat request into a priced estimate, shared by the estimate route and
 * the paid run, so the number the owner confirms is the number that is reserved.
 */
export function chatQuote(input: ReturnType<typeof validateGeminiChat>):
  | { ok: true; pricing: { prompt: number; completion: number }; price: GeminiPriceView }
  | { ok: false; error: string } {
  const support = geminiAdapterSupport();
  const pricing = support.text[input.model];
  if (!pricing) {
    return { ok: false, error: `Модель ${input.model} не поддержана текстовым маршрутом адаптера. Поддержаны: ${Object.keys(support.text).join(", ")}.` };
  }
  const promptChars = geminiChatPrompt(input).length;
  const attachmentTokens = input.attachments.reduce((sum, item) => sum + geminiAttachmentTokens(item), 0);
  // 3.1 Pro doubles the input and raises the output price above 200k tokens; a long file can get there.
  const long = input.model === "gemini-3.1-pro-preview" && attachmentTokens + promptChars / 2 > 200_000;
  const tier = long ? { prompt: 4 / 1e6, completion: 18 / 1e6 } : pricing;
  const estimate = estimateGeminiTextUsd(tier, { promptChars, imageCount: 0, attachmentTokens, maxOutputTokens: input.maxTokens });
  return { ok: true, pricing: tier, price: textPriceView(tier, support, estimate) };
}

function usageCostUsd(pricing: { prompt: number; completion: number } | undefined, usage: Record<string, unknown> | undefined): number | null {
  if (!pricing || !usage) return null;
  const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const input = number(usage.promptTokenCount);
  const output = number(usage.candidatesTokenCount) + number(usage.thoughtsTokenCount);
  if (input === 0 && output === 0) return null;
  return Number((input * pricing.prompt + output * pricing.completion).toFixed(8));
}

function panelContext(signal?: AbortSignal) {
  return { runId: `gemini-panel-${Date.now()}`, route: {} as never, outputDirectory: OUTPUT_DIRECTORY, nodeOutputs: {}, log: () => undefined, signal };
}

function inlineAttachments(attachments: GeminiAttachment[]): string[] {
  return attachments.map(item => `data:${item.mimeType};base64,${item.dataBase64}`);
}

type RunOptions = { token: string; model: string; prompt: string; attachments: GeminiAttachment[]; allowPaid: boolean; fetchImpl?: typeof fetch; signal?: AbortSignal };

/** Text goes through the existing gemini.llm node runner, so cost, provenance and the routing policy stay shared. */
export async function runGeminiTextRoute(options: RunOptions & { maxTokens: number }) {
  const runner = guardProviderRunner(PROVIDER, createGeminiLlmNodeRunner({ token: options.token, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) }));
  return runner({
    node: { id: "gemini-panel-chat", type: "gemini.llm", params: {} },
    params: {
      model: options.model,
      prompt: options.prompt,
      systemPrompt: "",
      max_tokens: options.maxTokens,
      images: inlineAttachments(options.attachments),
      routingPolicy: { allowPaid: options.allowPaid }
    },
    inputs: {},
    context: panelContext(options.signal)
  });
}

/** Images go through the existing gemini.nano-banana-2 runner, which writes the asset and the pricing quote. */
export async function runGeminiImageRoute(options: RunOptions & { aspectRatio?: string; imageSize?: string }) {
  const runner = guardProviderRunner(PROVIDER, createNanoBanana2NodeRunner({ token: options.token, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) }));
  return runner({
    node: { id: "gemini-panel-image", type: "gemini.nano-banana-2", params: {} },
    params: {
      providerModelId: options.model,
      model: options.model,
      prompt: options.prompt,
      ...(options.aspectRatio ? { aspectRatio: options.aspectRatio } : {}),
      ...(options.imageSize ? { imageSize: options.imageSize } : {}),
      images: inlineAttachments(options.attachments),
      routingPolicy: { allowPaid: options.allowPaid }
    },
    inputs: {},
    context: panelContext(options.signal)
  });
}

async function channelToken(channel: GeminiChannel): Promise<{ token: string }> {
  return { token: resolveGeminiChannelKey(channel, process.env).token };
}

/** The free chat: the Workshop's own free provider, one attempt with its bounded retries, never the paid key. */
export async function runGeminiFreeChat(input: { model: string; prompt: string; history?: Array<{ role: "user" | "model"; text: string }>; maxTokens: number; attachments: GeminiAttachment[] }, options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {}) {
  resolveGeminiChannelKey("free", process.env);
  try { return await geminiFreeGenerateText({ model: input.model, prompt: geminiChatPrompt(input), maxOutputTokens: input.maxTokens, images: input.attachments, ...options }); }
  catch (error) { recordModelProviderFailure(GEMINI_FREE_PROVIDER, error); throw error; }
}

export async function registerGeminiWorkshopRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/api/workshop/gemini/")) return;
    if (!await authorized(request)) return reply.code(403).send({ ok: false, error: "Owner session required in local Workshop" });
  });

  app.get("/api/workshop/gemini/status", async () => {
    const keys = geminiKeySeparation(process.env);
    return {
      ok: true,
      channels: {
        paid: {
          id: "paid",
          configured: keys.paidConfigured,
          keyEnv: GEMINI_PAID_KEY_ENV,
          status: keys.paidConfigured ? "ключ настроен" : "ключ не настроен",
          note: "Действующий платный ключ Google AI API. Сохранённый ключ не означает ни проверки доступа к модели, ни разрешения расходов."
        },
        free: { id: "free", keyEnv: GEMINI_FREE_KEY_ENV, configured: keys.freeConfigured, ...await freeChannel() }
      },
      budget: await geminiBudget(),
      modalities: GEMINI_MODALITIES,
      adapter: geminiAdapterSupport(),
      verifiedInThisSession: Object.fromEntries(verifiedModels),
      googleOne: GOOGLE_ONE_NOTE,
      busy,
      snapshotAt: new Date().toISOString()
    };
  });

  app.get("/api/workshop/gemini/models", async (_request, reply) => {
    const keys = geminiKeySeparation(process.env);
    if (!keys.paidConfigured) return reply.code(409).send({ ok: false, error: `Ключ ${GEMINI_PAID_KEY_ENV} не настроен: живой список моделей недоступен.` });
    const support = geminiAdapterSupport();
    try {
      // Read-only listing: pagination over /models, no inference and no spending.
      const [raw, catalog] = await Promise.all([
        createGeminiClient({ token: process.env[GEMINI_PAID_KEY_ENV] }).listModels(AbortSignal.timeout(15_000)),
        geminiModelsForCatalogV1()
      ]);
      const prices: Record<string, GeminiPriceView> = {};
      const pricingConfig = await readLocalGeminiPricingConfig();
      for (const id of Object.keys(support.text)) prices[id] = textPriceView(support.text[id], support, null);
      for (const id of support.image) prices[id] = await imagePriceView(id, pricingConfig);
      const models = classifyGeminiModels(
        raw,
        [
          ...catalog.map(row => ({ providerModelId: row.providerModelId, capabilities: row.capabilities, inputTypes: row.inputTypes, outputTypes: row.outputTypes })),
          // Panel-only text models are absent from the shared catalog but runnable here.
          ...Object.keys(support.text).filter(id => !catalog.some(row => row.providerModelId === id))
            .map(id => ({ providerModelId: id, capabilities: ["text.generate" as const], inputTypes: ["text" as const, "image" as const], outputTypes: ["text" as const] }))
        ],
        prices,
        Object.fromEntries(verifiedModels)
      );
      return {
        ok: true,
        models,
        counts: {
          discovered: models.length,
          adapterSupported: models.filter(model => model.availability !== "discovered").length,
          verified: models.filter(model => model.availability === "verified").length
        },
        listingNote: "Полный живой перечень Google. Присутствие модели в перечне не равно успешному вызову: цену и пригодность смотри в колонках рядом.",
        googleOne: GOOGLE_ONE_NOTE,
        snapshotAt: new Date().toISOString()
      };
    } catch (error) {
      return reply.code(502).send({ ok: false, error: safeError(error) });
    }
  });

  /**
   * Price of a concrete request before anything is spent: no provider call, no reservation, no generation.
   * The panel may enable its paid button only after this answers with an estimate it can show.
   */
  app.post("/api/workshop/gemini/chat/estimate", async (request, reply) => {
    let input: ReturnType<typeof validateGeminiChat>;
    try { input = validateGeminiChat(request.body); }
    catch (error) { return reply.code(400).send({ ok: false, error: safeError(error) }); }
    const quote = chatQuote(input);
    if (!quote.ok) return reply.code(409).send({ ok: false, error: quote.error });
    const budget = await geminiBudget();
    const decision = geminiSpendDecision({
      channel: input.channel, price: quote.price, remainingUsd: budget.remainingUsd, limitSet: budget.limitSet, budgetAvailable: budget.available, confirm: GEMINI_PAID_CONFIRM
    });
    return {
      ok: true,
      kind: "chat",
      model: input.model,
      price: quote.price,
      estimatedUsd: quote.price.estimatedUsd,
      allowed: decision.allowed,
      requiresOwnerConfirm: input.channel === "paid",
      ...(decision.reason ? { reason: decision.reason } : {}),
      budget,
      note: "Оценка-верхняя-граница по промпту, вложениям и потолку ответа. Это только расчёт: ни запроса к Gemini, ни резерва, ни генерации.",
      snapshotAt: new Date().toISOString()
    };
  });

  app.post("/api/workshop/gemini/image/estimate", async (request, reply) => {
    let input: ReturnType<typeof validateGeminiImage>;
    try { input = validateGeminiImage(request.body); }
    catch (error) { return reply.code(400).send({ ok: false, error: safeError(error) }); }
    const support = geminiAdapterSupport();
    if (!support.image.includes(input.model)) {
      return reply.code(409).send({ ok: false, error: `Модель ${input.model} не поддержана маршрутом изображений. Поддержаны: ${support.image.join(", ")}.` });
    }
    const price = await imagePriceView(input.model, undefined, input);
    const budget = await geminiBudget();
    const decision = geminiSpendDecision({
      channel: input.channel, price, remainingUsd: budget.remainingUsd, limitSet: budget.limitSet, budgetAvailable: budget.available, confirm: GEMINI_PAID_CONFIRM
    });
    return {
      ok: true,
      kind: "image",
      model: input.model,
      price,
      estimatedUsd: price.estimatedUsd,
      allowed: decision.allowed,
      requiresOwnerConfirm: input.channel === "paid",
      ...(decision.reason ? { reason: decision.reason } : {}),
      budget,
      note: "Оценка с запасом. Это только расчёт: ни запроса к Gemini, ни резерва, ни генерации.",
      snapshotAt: new Date().toISOString()
    };
  });

  app.post("/api/workshop/gemini/chat", async (request, reply) => {
    let input: ReturnType<typeof validateGeminiChat>;
    try { input = validateGeminiChat(request.body); }
    catch (error) { return reply.code(400).send({ ok: false, error: safeError(error) }); }
    if (input.channel === "free") {
      const free = await freeChannel();
      if (!free.selectable) return reply.code(409).send({ ok: false, error: free.note });
      if (!free.models.some(model => model.id === input.model)) return reply.code(409).send({ ok: false, error: `Бесплатно доступны только: ${free.models.map(model => model.id).join(", ")}.` });
      if (busy) return reply.code(409).send({ ok: false, error: "Панель Gemini уже выполняет запрос." });
      busy = true;
      try {
        const result = await runGeminiFreeChat(input, { signal: AbortSignal.timeout(180_000) });
        return { ok: true, channel: "free", model: input.model, text: redactGeminiSecrets(result.text, secrets()), usage: (result.output as { usageMetadata?: unknown } | undefined)?.usageMetadata ?? null, estimatedUsd: 0, actualUsd: 0,
          provenance: { provider: GEMINI_FREE_PROVIDER, model: input.model, capability: "text.generate", attachments: input.attachments.length }, budget: await geminiBudget(), snapshotAt: new Date().toISOString() };
      } catch (error) { return reply.code(502).send({ ok: false, error: safeError(error) }); }
      finally { busy = false; }
    }
    const quote = chatQuote(input);
    if (!quote.ok) return reply.code(409).send({ ok: false, error: quote.error });
    const { pricing, price } = quote;
    const budget = await geminiBudget();
    const decision = geminiSpendDecision({ channel: input.channel, price, remainingUsd: budget.remainingUsd, limitSet: budget.limitSet, budgetAvailable: budget.available, confirm: input.confirm });
    if (!decision.allowed) return reply.code(402).send({ ok: false, error: decision.reason, price, budget });
    if (busy) return reply.code(409).send({ ok: false, error: "Панель Gemini уже выполняет запрос." });
    let token: string;
    try { token = (await channelToken(input.channel)).token; }
    catch (error) { return reply.code(409).send({ ok: false, error: safeError(error) }); }

    const ops = await agentOpsInstance();
    const reservation = decision.reserveUsd > 0
      ? await ops?.providerSpend.reserve(PROVIDER, decision.reserveUsd, { purpose: `Мастерская → Gemini: текст ${input.model}` })
      : { granted: true as const, id: undefined };
    if (!reservation?.granted) return reply.code(402).send({ ok: false, error: reservation?.reason ?? "Резерв недельного бюджета не выдан.", price, budget });

    busy = true;
    try {
      const result = await runGeminiTextRoute({
        token,
        model: input.model,
        prompt: geminiChatPrompt(input),
        maxTokens: input.maxTokens,
        attachments: input.attachments,
        allowPaid: input.channel === "paid",
        signal: AbortSignal.timeout(180_000)
      });
      const output = result.output as Record<string, unknown>;
      const usage = output.actualUsage as Record<string, unknown> | undefined;
      const actualUsd = input.channel === "paid" ? usageCostUsd(pricing, usage) : 0;
      if (reservation.id) await ops?.providerSpend.settle(reservation.id, "spent", actualUsd ?? undefined);
      verifiedModels.set(input.model, new Date().toISOString());
      return {
        ok: true,
        channel: input.channel,
        model: input.model,
        text: redactGeminiSecrets(output.text, secrets()),
        usage: usage ?? null,
        price,
        estimatedUsd: decision.reserveUsd,
        actualUsd,
        provenance: { provider: PROVIDER, model: input.model, capability: "text.generate", attachments: input.attachments.length },
        budget: await geminiBudget(),
        snapshotAt: new Date().toISOString()
      };
    } catch (error) {
      // The provider may have billed a request whose answer never arrived: release only, never silently retry.
      if (reservation.id) await ops?.providerSpend.settle(reservation.id, "spent", actualUnknownCost(decision.reserveUsd));
      return reply.code(502).send({ ok: false, error: safeError(error), mayHaveSucceeded: true, price, budget: await geminiBudget() });
    } finally { busy = false; }
  });

  app.post("/api/workshop/gemini/image", async (request, reply) => {
    let input: ReturnType<typeof validateGeminiImage>;
    try { input = validateGeminiImage(request.body); }
    catch (error) { return reply.code(400).send({ ok: false, error: safeError(error) }); }
    if (input.channel === "free") return reply.code(409).send({ ok: false, error: "Бесплатные модели картинки не рисуют. Выбери платный канал." });
    const support = geminiAdapterSupport();
    if (!support.image.includes(input.model)) {
      return reply.code(409).send({ ok: false, error: `Модель ${input.model} не поддержана маршрутом изображений. Поддержаны: ${support.image.join(", ")}.` });
    }
    const price = await imagePriceView(input.model, undefined, input);
    const budget = await geminiBudget();
    const decision = geminiSpendDecision({ channel: input.channel, price, remainingUsd: budget.remainingUsd, limitSet: budget.limitSet, budgetAvailable: budget.available, confirm: input.confirm });
    if (!decision.allowed) return reply.code(402).send({ ok: false, error: decision.reason, price, budget });
    if (busy) return reply.code(409).send({ ok: false, error: "Панель Gemini уже выполняет запрос." });
    let token: string;
    try { token = (await channelToken(input.channel)).token; }
    catch (error) { return reply.code(409).send({ ok: false, error: safeError(error) }); }

    const ops = await agentOpsInstance();
    const reservation = decision.reserveUsd > 0
      ? await ops?.providerSpend.reserve(PROVIDER, decision.reserveUsd, { purpose: `Мастерская → Gemini: изображение ${input.model}` })
      : { granted: true as const, id: undefined };
    if (!reservation?.granted) return reply.code(402).send({ ok: false, error: reservation?.reason ?? "Резерв недельного бюджета не выдан.", price, budget });

    busy = true;
    try {
      const result = await runGeminiImageRoute({
        token,
        model: input.model,
        prompt: input.prompt,
        attachments: input.attachments,
        allowPaid: input.channel === "paid",
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(input.imageSize ? { imageSize: input.imageSize } : {}),
        signal: AbortSignal.timeout(300_000)
      });
      const output = result.output as Record<string, unknown>;
      const image = output.image as { localPath: string; filename: string; mimeType: string; sizeBytes: number } | undefined;
      if (!image) throw new Error("Gemini не вернул сохранённое изображение.");
      if (reservation.id) await ops?.providerSpend.settle(reservation.id, "spent");
      verifiedModels.set(input.model, new Date().toISOString());
      const bytes = await readFile(image.localPath);
      return {
        ok: true,
        channel: input.channel,
        model: input.model,
        image: {
          filename: image.filename,
          mimeType: image.mimeType,
          sizeBytes: image.sizeBytes,
          savedAs: image.localPath,
          dataBase64: `data:${image.mimeType};base64,${bytes.toString("base64")}`
        },
        text: redactGeminiSecrets(output.text ?? "", secrets()),
        price,
        estimatedUsd: decision.reserveUsd,
        actualUsd: null,
        provenance: { provider: PROVIDER, model: input.model, capability: input.attachments.length ? "image.edit" : "image.generate", attachments: input.attachments.length },
        budget: await geminiBudget(),
        snapshotAt: new Date().toISOString()
      };
    } catch (error) {
      if (reservation.id) await ops?.providerSpend.settle(reservation.id, "spent", actualUnknownCost(decision.reserveUsd));
      return reply.code(502).send({ ok: false, error: safeError(error), mayHaveSucceeded: true, price, budget: await geminiBudget() });
    } finally { busy = false; }
  });
}

/** A failed call may still have been billed; the reservation stays spent at the estimate instead of being freed. */
function actualUnknownCost(reserveUsd: number): number | undefined {
  return reserveUsd > 0 ? reserveUsd : undefined;
}
