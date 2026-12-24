/** View logic of the Workshop Gemini panel: what the owner may select and when a paid button may be pressed. */

export const GEMINI_PAID_CONFIRM = "ПОДТВЕРЖДАЮ ПЛАТНЫЙ ЗАПРОС GEMINI";
export const GEMINI_ATTACHMENT_LIMIT_BYTES = 20 * 1024 * 1024;
export const GEMINI_ATTACHMENT_TOTAL_BYTES = 30 * 1024 * 1024;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
/** Browsers name many files loosely or not at all, so the extension decides first. */
const TYPE_BY_EXTENSION: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", pdf: "application/pdf",
  mp4: "video/mp4", m4v: "video/mp4", mpeg: "video/mpeg", mpg: "video/mpeg", mov: "video/quicktime", webm: "video/webm",
  avi: "video/avi", wmv: "video/wmv", flv: "video/x-flv", "3gp": "video/3gpp",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", aac: "audio/aac", aif: "audio/aiff", aiff: "audio/aiff", m4a: "audio/mp4",
  ...Object.fromEntries("txt md csv tsv json jsonl xml html css js jsx ts tsx py glsl frag vert c h cpp cs java rs go sh ps1 bat yaml yml toml ini log srt vtt svg rtf".split(" ").map(ext => [ext, "text/plain"]))
};
export function geminiAttachmentType(file: { type: string; name: string }): string | null {
  const known = TYPE_BY_EXTENSION[file.name.split(".").pop()?.toLowerCase() ?? ""];
  if (known) return known;
  if (IMAGE_TYPES.includes(file.type) || file.type === "application/pdf") return file.type;
  return file.type.startsWith("text/") ? "text/plain" : null;
}
export const GEMINI_MAX_ATTACHMENTS = 4;

export type GeminiPanelRate =
  | { kind: "tokens"; promptUsdPerMTok: number; completionUsdPerMTok: number }
  | { kind: "image"; perImageUsd: number; sizes?: Record<string, number> };
export type GeminiPanelPrice = {
  status: "confirmed_official" | "owner_confirmed" | "unknown";
  /** Confirmed tariff of the model; present in the list even though no request has been priced yet. */
  rate: GeminiPanelRate | null;
  /** Estimate of one concrete request; null in the list, which is not the same as an unknown price. */
  estimatedUsd: number | null;
  currency: string;
  note: string;
  source: string | null;
  checkedAt: string | null;
  expiresAt: string | null;
};
/** Estimate of the request being composed, as answered by the server's read-only estimate route. */
export type GeminiPanelEstimate = {
  estimatedUsd: number | null;
  currency: string;
  allowed: boolean;
  reason?: string;
};
export type GeminiPanelModel = {
  id: string;
  displayName: string;
  methods: string[];
  inputModalities: string[];
  outputModalities: string[];
  availability: "discovered" | "adapter_supported" | "verified";
  availabilityNote: string;
  verifiedAt: string | null;
  price: GeminiPanelPrice;
};
export type GeminiPanelStatus = {
  channels: {
    paid: { configured: boolean; status: string; note: string };
    free: { selectable: boolean; status: string; note: string; models?: Array<{ id: string; displayName: string }> };
  };
  /** `available: false` means the weekly envelope could not be read at all: unknown, not zero and not unlimited. */
  budget: { limitSet: boolean; limitUsd: number; spentUsd: number; reservedUsd: number; remainingUsd: number; weekStart: string | null; available?: boolean; note?: string };
  adapter: { text: Record<string, unknown>; image: string[] };
};

export const AVAILABILITY_LABEL: Record<GeminiPanelModel["availability"], string> = {
  discovered: "обнаружена",
  adapter_supported: "поддержана адаптером",
  verified: "проверена вызовом"
};

/** A confirmed tariff, not a priced request. The list shows the tariff; the estimate comes per request. */
export function geminiPriceConfirmed(price: GeminiPanelPrice): boolean {
  return price.status !== "unknown" && price.rate !== null;
}

function priceOrigin(price: GeminiPanelPrice): string {
  return price.status === "confirmed_official" ? "подтверждённая цена" : "локальная ручная цена";
}

export function geminiRateLabel(price: GeminiPanelPrice): string {
  if (!geminiPriceConfirmed(price) || !price.rate) return "цена неизвестна";
  const rate = price.rate;
  const tariff = rate.kind === "tokens"
    ? `${rate.promptUsdPerMTok.toFixed(2)}/${rate.completionUsdPerMTok.toFixed(2)} ${price.currency} за 1 млн токенов (вход/выход)`
    : `${rate.perImageUsd.toFixed(4)} ${price.currency} за изображение`;
  return `${tariff} · ${priceOrigin(price)}`;
}

/** Shows the request estimate when one exists, otherwise the confirmed tariff — never a false «неизвестна». */
export function geminiPriceLabel(price: GeminiPanelPrice): string {
  if (!geminiPriceConfirmed(price)) return "цена неизвестна";
  if (price.estimatedUsd === null) return geminiRateLabel(price);
  return `${price.estimatedUsd.toFixed(4)} ${price.currency} · ${priceOrigin(price)}`;
}

export function geminiEstimateLabel(estimate: GeminiPanelEstimate | null | undefined, pending: boolean): string {
  if (pending) return "оценка считается…";
  if (!estimate || estimate.estimatedUsd === null) return "оценка не получена";
  return `${estimate.estimatedUsd.toFixed(4)} ${estimate.currency}`;
}

/** The checkbox names a sum only when one exists; otherwise it says plainly that there is nothing to confirm yet. */
/** The price of the request being typed: shown next to the send button, which is the confirmation. */
export function geminiPriceLine(estimate: GeminiPanelEstimate | null | undefined, pending: boolean): string {
  if (pending) return "Считаю цену запроса…";
  if (!estimate || estimate.estimatedUsd === null) return "Цену запроса заранее получить не вышло: лимит всё равно проверит сервер.";
  return `Этот запрос: до ${geminiEstimateLabel(estimate, false)}.`;
}

/** Who is answering, in words: «Gemini 4 Neon», not `gemini-4-neon`. */
export function geminiModelName(id: string): string {
  return id.split("-").map(part => part === "preview" ? "(preview)" : part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

const MODEL_ROLE: Record<string, string> = {
  "gemini-4-carbon": "старшая, для тяжёлого",
  "gemini-4-neon": "сильная, основная",
  "gemini-helium": "быстрая и дешёвая",
  "gemini-4-hydrogen": "предшественница Helium",
  "gemini-3.8-flash": "прошлое поколение, быстрая",
  "gemini-3.5-flash-lite": "самая дешёвая",
  "gemini-3.1-pro-preview": "прошлое поколение"
};
const MODEL_ORDER = Object.keys({ "gemini-4-neon": 0, "gemini-4-carbon": 0, "gemini-helium": 0 });

export function geminiModelLabel(model: GeminiPanelModel): string {
  const role = MODEL_ROLE[model.id];
  return `${geminiModelName(model.id)}${role ? ` — ${role}` : ""} · ${geminiPriceLabel(model.price)}`;
}

function modelRank(id: string): number {
  const rank = MODEL_ORDER.indexOf(id);
  return rank < 0 ? MODEL_ORDER.length : rank;
}

/** Only models our adapter drives can be chosen for a run; the rest stay visible in the list as read-only facts. */
export function geminiRunnableModels(models: GeminiPanelModel[], kind: "text" | "image"): GeminiPanelModel[] {
  return models.filter(model => model.availability !== "discovered"
    && (kind === "image" ? model.outputModalities.includes("image") : model.outputModalities.includes("text")))
    // A model that cannot run for want of a price never comes first.
    .sort((a, b) => Number(geminiPriceConfirmed(b.price)) - Number(geminiPriceConfirmed(a.price)) || modelRank(a.id) - modelRank(b.id));
}

/** The free project's models in the same shape: nothing to price and nothing to confirm. */
export function geminiFreeModels(status: GeminiPanelStatus | undefined): GeminiPanelModel[] {
  return (status?.channels.free.models ?? []).map(model => ({ ...model, methods: ["generateContent"], inputModalities: ["text", "image"], outputModalities: ["text"], availability: "adapter_supported", availabilityNote: "", verifiedAt: null,
    price: { status: "confirmed_official", rate: { kind: "tokens", promptUsdPerMTok: 0, completionUsdPerMTok: 0 }, estimatedUsd: 0, currency: "USD", note: "Бесплатный проект Google без оплаты.", source: null, checkedAt: null, expiresAt: null } }));
}

export type GeminiSubmitState = {
  channel: "paid" | "free";
  prompt: string;
  model?: GeminiPanelModel;
  busy: boolean;
  status?: GeminiPanelStatus;
  attachments: number;
  requiresAttachment?: boolean;
  image?: boolean;
  /** Estimate of this very request from the server; the send button does not wait for it. */
  estimate?: GeminiPanelEstimate | null;
  estimatePending?: boolean;
};

/**
 * Nothing starts by itself: a paid run needs a selected supported model, a confirmed price, a weekly limit
 * with money left, and the owner's checkbox. The reason is always shown instead of a silently dead button.
 */
export function geminiSubmitBlock(state: GeminiSubmitState): string | null {
  if (state.busy) return "Запрос уже выполняется.";
  if (!state.prompt.trim()) return "Введите запрос.";
  if (!state.model) return "Выберите модель, поддержанную адаптером.";
  if (state.attachments > GEMINI_MAX_ATTACHMENTS) return `Не больше ${GEMINI_MAX_ATTACHMENTS} вложений.`;
  if (state.requiresAttachment && state.attachments === 0) return "Для правки приложите исходное изображение.";
  if (state.channel === "free") {
    if (state.image) return "Бесплатные модели картинки не рисуют. Выбери платный канал.";
    return state.status?.channels.free.selectable ? null : (state.status?.channels.free.note ?? "Бесплатный канал: подключение не завершено.");
  }
  if (!state.status?.channels.paid.configured) return "Платный ключ Gemini не настроен.";
  if (state.status.budget.available === false) return state.status.budget.note || "Недельный конверт gemini не читается — платный запуск заблокирован.";
  if (!geminiPriceConfirmed(state.model.price)) return "Цена этой модели не подтверждена — платный запуск заблокирован.";
  if (!state.status.budget.limitSet) return "Недельный лимит gemini не задан: Система → «Деньги провайдеров».";
  if (state.status.budget.remainingUsd <= 0) return "Недельный бюджет gemini исчерпан.";
  if (state.estimatePending || !state.estimate || state.estimate.estimatedUsd === null) return null;
  if (state.estimate.estimatedUsd > state.status.budget.remainingUsd) {
    return `Недельного бюджета не хватает: нужно ${state.estimate.estimatedUsd.toFixed(4)} $, осталось ${state.status.budget.remainingUsd.toFixed(4)} $.`;
  }
  if (!state.estimate.allowed) return state.estimate.reason ?? "Сервер не разрешил платный запрос.";
  return null;
}

export function geminiAttachmentError(file: { type: string; size: number; name: string }, imagesOnly = false): string | null {
  const type = geminiAttachmentType(file);
  if (imagesOnly && !IMAGE_TYPES.includes(type ?? "")) return `${file.name}: для рисования годятся только PNG, JPEG и WebP.`;
  if (!type) return `${file.name}: такой файл Gemini не прочтёт. Годятся картинки, PDF, видео, аудио и текст; Word и Excel сохрани в PDF.`;
  if (file.size > GEMINI_ATTACHMENT_LIMIT_BYTES) return `${file.name}: больше ${Math.round(GEMINI_ATTACHMENT_LIMIT_BYTES / (1024 * 1024))} МиБ.`;
  return null;
}

export function geminiBudgetLine(status: GeminiPanelStatus | undefined): string {
  if (!status) return "Бюджет провайдера неизвестен.";
  const { limitSet, limitUsd, spentUsd, reservedUsd, remainingUsd } = status.budget;
  if (status.budget.available === false) return status.budget.note || "Недельный конверт gemini сейчас не читается — платные запросы заблокированы.";
  if (!limitSet) return "Недельный лимит gemini не задан — платные запросы заблокированы.";
  return `Неделя: лимит ${limitUsd.toFixed(2)} $ · потрачено ${spentUsd.toFixed(4)} $ · в резерве ${reservedUsd.toFixed(4)} $ · осталось ${remainingUsd.toFixed(4)} $`;
}

export type GeminiHistorySource = { role: "owner" | "gemini"; text: string; channel: "paid" | "free"; chat: boolean; pending?: boolean };
/** Must stay within the server's bound. */
const HISTORY_MAX_CHARS = 32_000;
const HISTORY_MAX_PAIRS = 20;

/**
 * The newest question-answer pairs that fit. On the free channel only turns already made there are sent:
 * Google may train on them, so nothing said on the paid channel may leak into it.
 */
export function geminiHistory(turns: GeminiHistorySource[], channel: "paid" | "free"): Array<{ role: "user" | "model"; text: string }> {
  const usable = turns.filter(turn => turn.chat && !turn.pending && (channel === "paid" || turn.channel === "free"));
  const history: Array<{ role: "user" | "model"; text: string }> = [];
  let total = 0;
  for (let index = usable.length - 2; index >= 0 && history.length < HISTORY_MAX_PAIRS * 2; index -= 2) {
    const question = usable[index]!, answer = usable[index + 1]!;
    total += question.text.length + answer.text.length;
    if (total > HISTORY_MAX_CHARS) break;
    history.unshift({ role: "user", text: question.text }, { role: "model", text: answer.text });
  }
  return history;
}
