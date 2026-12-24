import { inflateSync } from "node:zlib";
/**
 * Guards for the Workshop Gemini panel: which channel may run, what the owner is shown about a model,
 * and whether a paid call is allowed at all. Pure functions on purpose — no keys, network or server here,
 * so every rule (key separation, unknown pricing, no fallback, no secret leak, honest availability,
 * no automatic generation) is testable in isolation.
 */

/** The existing provider id of the weekly money envelope; the panel never opens a second account. */
export const GEMINI_PROVIDER = "gemini";
export const GEMINI_PAID_KEY_ENV = "GEMINI_API_KEY";
/** Separate project key without billing. The paid key is never reused for the free channel. */
export const GEMINI_FREE_KEY_ENV = "GEMINI_FREE_API_KEY";
/** A paid call happens only when the owner repeats this phrase in the request body. */
export const GEMINI_PAID_CONFIRM = "ПОДТВЕРЖДАЮ ПЛАТНЫЙ ЗАПРОС GEMINI";

export type GeminiChannel = "paid" | "free";
export type GeminiEnv = Record<string, string | undefined>;

/** Only the shape, never the value, of the two keys is reported to the UI. */
export function geminiKeySeparation(env: GeminiEnv): { paidConfigured: boolean; freeConfigured: boolean; separate: boolean } {
  const paid = env[GEMINI_PAID_KEY_ENV]?.trim() ?? "";
  const free = env[GEMINI_FREE_KEY_ENV]?.trim() ?? "";
  return { paidConfigured: Boolean(paid), freeConfigured: Boolean(free), separate: Boolean(free) && free !== paid };
}

/** Resolves the key of exactly one channel. A missing free key is a refusal, never a fall back to the paid key. */
export function resolveGeminiChannelKey(channel: GeminiChannel, env: GeminiEnv): { envVar: string; token: string } {
  const paid = env[GEMINI_PAID_KEY_ENV]?.trim() ?? "";
  if (channel === "paid") {
    if (!paid) throw new Error(`Платный ключ Gemini не настроен. Мастерская → Система → «API-ключи» → Gemini (${GEMINI_PAID_KEY_ENV}).`);
    return { envVar: GEMINI_PAID_KEY_ENV, token: paid };
  }
  const free = env[GEMINI_FREE_KEY_ENV]?.trim() ?? "";
  if (!free) throw new Error(`Бесплатный канал Gemini требует отдельный ключ проекта без billing (${GEMINI_FREE_KEY_ENV}). Платный ключ для него не используется.`);
  if (free === paid) throw new Error("Бесплатный канал не может работать на платном ключе: нужен отдельный проект без billing.");
  return { envVar: GEMINI_FREE_KEY_ENV, token: free };
}

/**
 * The free channel is the Workshop's own `gemini_free` provider (Helium, Hydrogen). It is offered only with a separate
 * key of the no-billing project and with models that project really sees now; there is no paid fallback behind it.
 */
export function geminiFreeChannelState(models: Array<{ id: string; displayName: string }>, env: GeminiEnv): {
  selectable: boolean; status: string; keySeparate: boolean; models: Array<{ id: string; displayName: string }>; note: string;
} {
  const keys = geminiKeySeparation(env), selectable = keys.separate && models.length > 0;
  const reason = !keys.freeConfigured ? `нет отдельного ключа ${GEMINI_FREE_KEY_ENV} (Мастерская → Система → «API-ключи»)`
    : !keys.separate ? "отдельный ключ совпадает с платным" : "Google сейчас не показал бесплатных моделей этому проекту или срок проверки бесплатности истёк";
  return {
    selectable, status: selectable ? "доступен, 0 $" : "недоступен", keySeparate: keys.separate, models: selectable ? models : [],
    note: selectable
      ? "Бесплатный проект Google без оплаты: чат и разбор картинок. Google может использовать присланное для обучения, личное сюда не отправляй. Рисовать картинки бесплатные модели не умеют."
      : `Бесплатный канал недоступен: ${reason}. Платного запасного пути у него нет.`
  };
}

/** Modalities the panel can actually run. Anything without an implemented, checked route stays unsupported. */
export const GEMINI_MODALITIES: Array<{ id: string; title: string; status: "supported" | "unsupported"; note: string }> = [
  { id: "text", title: "Текст", status: "supported", note: "gemini.llm через существующий Model Gateway." },
  { id: "image_in", title: "Изображения на вход", status: "supported", note: "До 4 вложений, только явно выбранные файлы." },
  { id: "image_out", title: "Генерация и правка изображений", status: "supported", note: "gemini.nano-banana-2 через тот же шлюз; нужна подтверждённая цена." },
  { id: "pdf", title: "PDF и текстовые файлы", status: "supported", note: "Уходят в чат вместе с вопросом, до 20 МиБ на файл. Word и Excel — сохранить в PDF." },
  { id: "audio", title: "Аудио на вход", status: "supported", note: "Уходит в чат вместе с вопросом." },
  { id: "video", title: "Видео на вход", status: "supported", note: "Разбор своего ролика в чате. Генерация видео (Veo и подобные) не подключена." },
  { id: "tts", title: "Речь и музыка", status: "unsupported", note: "Нет реализованного маршрута; статус честно «недоступно»." }
];

export type GeminiPriceStatus = "confirmed_official" | "owner_confirmed" | "unknown";
/** The tariff of the model itself. Exists without any request, so a model list can show it honestly. */
export type GeminiPriceRate =
  | { kind: "tokens"; promptUsdPerMTok: number; completionUsdPerMTok: number }
  | { kind: "image"; perImageUsd: number; sizes?: Record<string, number> };
export type GeminiPriceView = {
  status: GeminiPriceStatus;
  /** Confirmed tariff; null only when there is no confirmed price at all. */
  rate: GeminiPriceRate | null;
  /** Cost of one concrete request. null in the catalog, where no request exists yet — never «unknown price». */
  estimatedUsd: number | null;
  currency: string;
  note: string;
  source: string | null;
  checkedAt: string | null;
  expiresAt: string | null;
};

export function unknownGeminiPrice(note: string): GeminiPriceView {
  return { status: "unknown", rate: null, estimatedUsd: null, currency: "USD", note, source: null, checkedAt: null, expiresAt: null };
}

/** True when the model has a confirmed tariff. Says nothing about any single request's estimate. */
export function geminiPriceConfirmed(price: GeminiPriceView): boolean {
  return price.status !== "unknown" && price.rate !== null;
}

/** Conservative upper bound: the reservation must not be smaller than the real bill. */
/** Four holds for English only: Russian takes about two characters a token at worst. */
export const GEMINI_CHARS_PER_TOKEN = 2;
export const GEMINI_TOKENS_PER_IMAGE = 1600;

export function estimateGeminiTextUsd(
  pricing: { prompt: number; completion: number },
  input: { promptChars: number; imageCount: number; attachmentTokens?: number; maxOutputTokens: number }
): number {
  const promptTokens = Math.ceil(Math.max(0, input.promptChars) / GEMINI_CHARS_PER_TOKEN) + Math.max(0, input.imageCount) * GEMINI_TOKENS_PER_IMAGE + Math.max(0, input.attachmentTokens ?? 0);
  const usd = promptTokens * pricing.prompt + Math.max(1, input.maxOutputTokens) * pricing.completion;
  return Number(usd.toFixed(8));
}

const PDF_TOKENS_PER_PAGE = 1100;
const VIDEO_TOKENS_PER_SECOND = 300;
const AUDIO_TOKENS_PER_SECOND = 32;

/** Pages named by the PDF itself, also inside compressed object streams. 0 when nothing can be read. */
function pdfPages(data: Buffer): number {
  let pages = 0, declared = 0;
  const scan = (text: string) => {
    pages += text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
    for (const match of text.matchAll(/\/Count\s+(\d{1,6})/g)) if (/\/Type\s*\/Pages/.test(text)) declared = Math.max(declared, Number(match[1]));
  };
  const raw = data.toString("latin1");
  scan(raw);
  for (const match of raw.matchAll(/\/ObjStm[\s\S]{0,300}?stream\r?\n/g)) {
    const start = match.index! + match[0].length, end = raw.indexOf("endstream", start);
    if (end < 0) continue;
    try { scan(inflateSync(data.subarray(start, end), { maxOutputLength: 8 * 1024 * 1024 }).toString("latin1")); } catch { /* unreadable stream */ }
  }
  return Math.max(pages, declared);
}

/** Duration written in an MP4/MOV header; null for other containers. */
function mp4Seconds(data: Buffer): number | null {
  const at = data.indexOf("mvhd", 0, "latin1");
  if (at < 0 || at + 36 > data.length) return null;
  const long = data[at + 4] === 1;
  const scale = data.readUInt32BE(at + (long ? 24 : 16));
  const duration = long ? Number(data.readBigUInt64BE(at + 28)) : data.readUInt32BE(at + 20);
  return scale > 0 && duration > 0 ? duration / scale : null;
}

/** Deliberately generous: it only sizes the reservation, the ledger is settled with Google's real token count. */
export function geminiAttachmentTokens(item: GeminiAttachment): number {
  if (item.mimeType.startsWith("image/")) return GEMINI_TOKENS_PER_IMAGE;
  if (item.mimeType === "text/plain") return Math.ceil(item.bytes / GEMINI_CHARS_PER_TOKEN);
  const data = Buffer.from(item.dataBase64, "base64");
  if (item.mimeType === "application/pdf") return (pdfPages(data) || Math.ceil(item.bytes / 3000)) * PDF_TOKENS_PER_PAGE;
  // Unknown duration: assume a very low bitrate, so the clip is never counted shorter than it is.
  if (item.mimeType.startsWith("video/")) return Math.ceil((mp4Seconds(data) ?? item.bytes / 12_500) * VIDEO_TOKENS_PER_SECOND);
  return Math.ceil((mp4Seconds(data) ?? item.bytes / 4_000) * AUDIO_TOKENS_PER_SECOND);
}

/** The weekly provider envelope as the panel shows it. `available: false` means unknown, never zero or unlimited. */
export type GeminiBudgetView = {
  weekStart: string | null;
  limitSet: boolean;
  limitUsd: number;
  spentUsd: number;
  reservedUsd: number;
  remainingUsd: number;
  available: boolean;
  note: string;
};
type GeminiProviderWeekLike = { provider: string; limit?: unknown; limitUsd?: number; spentUsd?: number; reservedUsd?: number; remainingUsd?: number };

/** Reads the existing provider envelope; a missing row is «limit not set», not free money. */
export function geminiBudgetView(status: { weekStart?: string | null; providers?: readonly GeminiProviderWeekLike[] } | null | undefined): GeminiBudgetView {
  const week = status?.providers?.find(entry => entry.provider === GEMINI_PROVIDER);
  return {
    weekStart: status?.weekStart ?? null,
    limitSet: Boolean(week?.limit),
    limitUsd: week?.limitUsd ?? 0,
    spentUsd: week?.spentUsd ?? 0,
    reservedUsd: week?.reservedUsd ?? 0,
    remainingUsd: week?.remainingUsd ?? 0,
    available: true,
    note: ""
  };
}

/** The envelope could not be read (service starting, closing, storage busy): say so instead of inventing a remainder. */
export function geminiBudgetUnavailable(detail: string): GeminiBudgetView {
  return {
    weekStart: null, limitSet: false, limitUsd: 0, spentUsd: 0, reservedUsd: 0, remainingUsd: 0, available: false,
    note: `Недельный конверт провайдера ${GEMINI_PROVIDER} сейчас не читается (${detail}). Платные запросы заблокированы, остаток не выдумывается.`
  };
}

/**
 * The only place that may permit a paid Gemini call. Unknown price, missing confirmation or an exhausted
 * weekly envelope all refuse; nothing here can run by itself.
 */
export function geminiSpendDecision(input: {
  channel: GeminiChannel;
  price: GeminiPriceView;
  remainingUsd: number;
  limitSet: boolean;
  /** False when the weekly envelope could not be read at all; an unknown envelope may not be spent against. */
  budgetAvailable?: boolean;
  confirm?: unknown;
}): { allowed: boolean; reserveUsd: number; reason?: string } {
  if (input.channel === "free") return { allowed: true, reserveUsd: 0 };
  if (input.confirm !== GEMINI_PAID_CONFIRM) {
    return { allowed: false, reserveUsd: 0, reason: "Платный запрос Gemini выполняется только по явному подтверждению владельца в этом же запросе." };
  }
  if (!geminiPriceConfirmed(input.price)) {
    return { allowed: false, reserveUsd: 0, reason: `Цена этой модели не подтверждена (${input.price.note}). Платный вызов заблокирован, оценка не выдумывается.` };
  }
  if (input.price.estimatedUsd === null || !(input.price.estimatedUsd > 0)) {
    return { allowed: false, reserveUsd: 0, reason: "Стоимость этого запроса не рассчитана: платный вызов без подтверждённой оценки не выполняется." };
  }
  if (input.budgetAvailable === false) {
    return { allowed: false, reserveUsd: 0, reason: `Недельный конверт провайдера ${GEMINI_PROVIDER} сейчас не читается: платный вызов заблокирован до того, как конверт ответит.` };
  }
  if (!input.limitSet) {
    return { allowed: false, reserveUsd: 0, reason: "Недельный лимит провайдера gemini не задан: Мастерская → Система → «Деньги провайдеров»." };
  }
  if (input.price.estimatedUsd > input.remainingUsd) {
    return {
      allowed: false,
      reserveUsd: 0,
      reason: `Недельный бюджет gemini: осталось ${input.remainingUsd.toFixed(4)} $, для запроса нужно ${input.price.estimatedUsd.toFixed(4)} $.`
    };
  }
  return { allowed: true, reserveUsd: input.price.estimatedUsd };
}

export type GeminiRawModel = {
  name: string;
  displayName?: string;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
};
export type GeminiCatalogRow = {
  providerModelId: string;
  capabilities?: string[];
  inputTypes?: string[];
  outputTypes?: string[];
};
export type GeminiModelRow = {
  id: string;
  displayName: string;
  methods: string[];
  inputModalities: string[];
  outputModalities: string[];
  /** discovered → только в живом перечне Google; adapter_supported → умеет наш адаптер; verified → был успешный вызов. */
  availability: "discovered" | "adapter_supported" | "verified";
  availabilityNote: string;
  verifiedAt: string | null;
  price: GeminiPriceView;
};

const AVAILABILITY_NOTE: Record<GeminiModelRow["availability"], string> = {
  discovered: "Обнаружена в живом перечне Google. Перечисление не означает, что вызов пройдёт.",
  adapter_supported: "Поддержана адаптером SnarkRoute, но успешного вызова в этом сеансе сервера не было.",
  verified: "Успешно проверена живым вызовом в этом сеансе сервера."
};

/**
 * Raw Google listing stays raw; the normalized catalog only adds modalities and price.
 * A model missing from the normalized catalog is reported as merely discovered, never as working.
 */
export function classifyGeminiModels(
  raw: GeminiRawModel[],
  catalog: GeminiCatalogRow[],
  prices: Record<string, GeminiPriceView>,
  verified: Record<string, string> = {}
): GeminiModelRow[] {
  const byId = new Map(catalog.map(row => [row.providerModelId, row]));
  return raw
    .filter(model => typeof model.name === "string" && model.name.trim())
    .map(model => {
      const id = model.name.replace(/^models\//, "");
      const row = byId.get(id);
      const verifiedAt = verified[id] ?? null;
      const availability: GeminiModelRow["availability"] = verifiedAt ? "verified" : row ? "adapter_supported" : "discovered";
      return {
        id,
        displayName: (model.displayName || id).slice(0, 160),
        methods: (model.supportedGenerationMethods ?? []).filter(method => typeof method === "string").slice(0, 20),
        inputModalities: row?.inputTypes ?? [],
        outputModalities: row?.outputTypes ?? [],
        availability,
        availabilityNote: AVAILABILITY_NOTE[availability],
        verifiedAt,
        price: prices[id] ?? unknownGeminiPrice(row ? "Цена не подтверждена." : "Модель не поддержана адаптером: цена не считается.")
      };
    });
}

export type GeminiAttachment = { mimeType: string; dataBase64: string; bytes: number };
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
/** What the chat sends inline; Office files are not readable by Gemini and are refused. */
const ATTACHMENT_MIME = new Set([...IMAGE_MIME, "application/pdf", "text/plain",
  "video/mp4", "video/mpeg", "video/quicktime", "video/webm", "video/avi", "video/wmv", "video/x-flv", "video/3gpp",
  "audio/mpeg", "audio/wav", "audio/ogg", "audio/flac", "audio/aac", "audio/aiff", "audio/mp4"]);
const ATTACHMENT_LIMIT_BYTES = 20 * 1024 * 1024;
const ATTACHMENT_TOTAL_BYTES = 30 * 1024 * 1024;
export const GEMINI_MAX_ATTACHMENTS = 4;

/** Attachments arrive only as inline data URIs chosen by the owner; local paths and URLs are refused. */
export function validateGeminiAttachments(value: unknown, max = GEMINI_MAX_ATTACHMENTS, imagesOnly = false): GeminiAttachment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("Вложения передаются списком.");
  if (value.length > max) throw new Error(`Не больше ${max} вложений за запрос.`);
  let total = 0;
  return value.map(entry => {
    if (typeof entry !== "string") throw new Error("Вложение передаётся как data URI выбранного файла.");
    if (/^(?:https?|file|ftp):/i.test(entry) || /^[a-zA-Z]:[\\/]/.test(entry) || entry.startsWith("/") || entry.startsWith("\\\\")) {
      throw new Error("Панель не читает файлы по пути или ссылке: вложи выбранный файл.");
    }
    const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(entry);
    if (!match) throw new Error("Вложение должно быть data URI с base64-содержимым выбранного файла.");
    const mimeType = match[1].toLowerCase();
    if (!(imagesOnly ? IMAGE_MIME : ATTACHMENT_MIME).has(mimeType)) throw new Error(imagesOnly
      ? `Для рисования годятся только PNG, JPEG и WebP; получено ${mimeType}.`
      : `Такой файл Gemini не прочтёт: ${mimeType}. Годятся картинки, PDF, видео, аудио и текст.`);
    const dataBase64 = match[2].replace(/\s+/g, "");
    const bytes = Math.floor((dataBase64.length * 3) / 4);
    if (bytes <= 0) throw new Error("Пустое вложение.");
    if (bytes > ATTACHMENT_LIMIT_BYTES) throw new Error(`Вложение больше ${ATTACHMENT_LIMIT_BYTES} байт.`);
    total += bytes;
    if (total > ATTACHMENT_TOTAL_BYTES) throw new Error(`Суммарный размер вложений больше ${ATTACHMENT_TOTAL_BYTES} байт.`);
    return { mimeType, dataBase64, bytes };
  });
}

export const GEMINI_MODEL_ID = /^gemini-[a-z0-9.-]{1,80}$/;
const ASPECT_RATIOS = new Set(["1:1", "3:4", "4:3", "9:16", "16:9"]);
const IMAGE_SIZES = new Set(["1K", "2K", "4K"]);

function requireObject(data: unknown, allowed: string[]): Record<string, unknown> {
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("Некорректное тело запроса.");
  const value = data as Record<string, unknown>;
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`Лишнее поле запроса: ${key}`);
  return value;
}

function requireChannel(value: unknown): GeminiChannel {
  if (value !== "paid" && value !== "free") throw new Error("Канал запроса: paid или free.");
  return value;
}

function requirePrompt(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
    throw new Error(`Запрос должен быть текстом от 1 до ${limit} символов без управляющих символов.`);
  }
  return value;
}

export type GeminiChatRequest = {
  history?: GeminiHistoryTurn[];
  channel: GeminiChannel;
  model: string;
  prompt: string;
  maxTokens: number;
  attachments: GeminiAttachment[];
  confirm?: string;
};

export type GeminiHistoryTurn = { role: "user" | "model"; text: string };
export const GEMINI_HISTORY_MAX_CHARS = 32_000;
export const GEMINI_HISTORY_MAX_TURNS = 40;

/** Earlier turns of the same conversation; bounded, because every one of them is paid for again. */
export function validateGeminiHistory(value: unknown): GeminiHistoryTurn[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > GEMINI_HISTORY_MAX_TURNS) throw new Error(`history — не больше ${GEMINI_HISTORY_MAX_TURNS} реплик.`);
  let total = 0;
  return value.map(item => {
    const turn = item as { role?: unknown; text?: unknown } | null;
    if (!turn || (turn.role !== "user" && turn.role !== "model") || typeof turn.text !== "string") throw new Error("Реплика history: role user или model и text.");
    total += turn.text.length;
    if (total > GEMINI_HISTORY_MAX_CHARS) throw new Error(`История разговора длиннее ${GEMINI_HISTORY_MAX_CHARS} знаков.`);
    return { role: turn.role, text: turn.text };
  });
}

/** What the model actually receives: the adapter takes one text, so earlier turns travel as a transcript. */
export function geminiChatPrompt(input: { prompt: string; history?: GeminiHistoryTurn[] }): string {
  if (!input.history?.length) return input.prompt;
  const transcript = input.history.map(turn => `${turn.role === "user" ? "[Пользователь]" : "[Ты]"}: ${turn.text}`).join("\n\n");
  return `Продолжение разговора. Сначала прежние реплики, затем новое сообщение — ответь на него.\n\n${transcript}\n\n[Новое сообщение пользователя]: ${input.prompt}`;
}

export function validateGeminiChat(data: unknown): GeminiChatRequest {
  const value = requireObject(data, ["channel", "model", "prompt", "maxTokens", "attachments", "confirm", "history"]);
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!GEMINI_MODEL_ID.test(model)) throw new Error("Некорректный идентификатор модели Gemini.");
  if (typeof value.maxTokens !== "number" || !Number.isInteger(value.maxTokens) || value.maxTokens < 1 || value.maxTokens > 4096) {
    throw new Error("maxTokens — целое число от 1 до 4096.");
  }
  return {
    channel: requireChannel(value.channel),
    model,
    prompt: requirePrompt(value.prompt, 8000),
    history: validateGeminiHistory(value.history),
    maxTokens: value.maxTokens,
    attachments: validateGeminiAttachments(value.attachments),
    ...(typeof value.confirm === "string" ? { confirm: value.confirm } : {})
  };
}

export type GeminiImageRequest = {
  channel: GeminiChannel;
  model: string;
  prompt: string;
  aspectRatio?: string;
  imageSize?: string;
  attachments: GeminiAttachment[];
  confirm?: string;
};

export function validateGeminiImage(data: unknown): GeminiImageRequest {
  const value = requireObject(data, ["channel", "model", "prompt", "aspectRatio", "imageSize", "attachments", "confirm"]);
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!GEMINI_MODEL_ID.test(model)) throw new Error("Некорректный идентификатор модели Gemini.");
  if (value.aspectRatio !== undefined && !(typeof value.aspectRatio === "string" && ASPECT_RATIOS.has(value.aspectRatio))) {
    throw new Error("Соотношение сторон не из списка.");
  }
  if (value.imageSize !== undefined && !(typeof value.imageSize === "string" && IMAGE_SIZES.has(value.imageSize))) {
    throw new Error("Размер изображения не из списка.");
  }
  return {
    channel: requireChannel(value.channel),
    model,
    prompt: requirePrompt(value.prompt, 4000),
    ...(typeof value.aspectRatio === "string" ? { aspectRatio: value.aspectRatio } : {}),
    ...(typeof value.imageSize === "string" ? { imageSize: value.imageSize } : {}),
    attachments: validateGeminiAttachments(value.attachments, GEMINI_MAX_ATTACHMENTS, true),
    ...(typeof value.confirm === "string" ? { confirm: value.confirm } : {})
  };
}

/** Provider errors may echo the key or the whole request: nothing with a secret reaches the UI or the log. */
export function redactGeminiSecrets(text: unknown, secrets: Array<string | undefined>): string {
  let value = typeof text === "string" ? text : String(text ?? "");
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 8) value = value.split(trimmed).join("[скрыто]");
  }
  return value
    .replace(/([?&](?:key|api_key|access_token)=)[^\s&"']+/gi, "$1[скрыто]")
    .replace(/("?x-goog-api-key"?\s*[:=]\s*"?)[^\s"',;]+/gi, "$1[скрыто]")
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/g, "[скрыто]")
    .slice(0, 2000);
}
