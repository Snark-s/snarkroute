/** View logic of the Workshop Gemini panel: what the owner may select and when a paid button may be pressed. */

export const GEMINI_PAID_CONFIRM = "ПОДТВЕРЖДАЮ ПЛАТНЫЙ ЗАПРОС GEMINI";
export const GEMINI_ATTACHMENT_TYPES = ["image/png", "image/jpeg", "image/webp"];
export const GEMINI_ATTACHMENT_LIMIT_BYTES = 5 * 1024 * 1024;
export const GEMINI_MAX_ATTACHMENTS = 4;

export type GeminiPanelPrice = {
  status: "confirmed_official" | "owner_confirmed" | "unknown";
  estimatedUsd: number | null;
  currency: string;
  note: string;
  source: string | null;
  checkedAt: string | null;
  expiresAt: string | null;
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
    free: { selectable: boolean; status: string; note: string; dependencyTask: string; dependencyState: string };
  };
  budget: { limitSet: boolean; limitUsd: number; spentUsd: number; reservedUsd: number; remainingUsd: number; weekStart: string | null };
  adapter: { text: Record<string, unknown>; image: string[] };
};

export const AVAILABILITY_LABEL: Record<GeminiPanelModel["availability"], string> = {
  discovered: "обнаружена",
  adapter_supported: "поддержана адаптером",
  verified: "проверена вызовом"
};

export function geminiPriceLabel(price: GeminiPanelPrice): string {
  if (price.status === "unknown" || price.estimatedUsd === null) return "цена неизвестна";
  const amount = `${price.estimatedUsd.toFixed(4)} ${price.currency}`;
  return price.status === "confirmed_official" ? `${amount} · подтверждённая цена` : `${amount} · локальная ручная цена`;
}

export function geminiModelLabel(model: GeminiPanelModel): string {
  return `${model.id} · ${AVAILABILITY_LABEL[model.availability]} · ${geminiPriceLabel(model.price)}`;
}

/** Only models our adapter drives can be chosen for a run; the rest stay visible in the list as read-only facts. */
export function geminiRunnableModels(models: GeminiPanelModel[], kind: "text" | "image"): GeminiPanelModel[] {
  return models.filter(model => model.availability !== "discovered"
    && (kind === "image" ? model.outputModalities.includes("image") : model.outputModalities.includes("text")));
}

export type GeminiSubmitState = {
  channel: "paid" | "free";
  prompt: string;
  model?: GeminiPanelModel;
  confirmed: boolean;
  busy: boolean;
  status?: GeminiPanelStatus;
  attachments: number;
  requiresAttachment?: boolean;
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
    return state.status?.channels.free.selectable ? null : (state.status?.channels.free.note ?? "Бесплатный канал: подключение не завершено.");
  }
  if (!state.status?.channels.paid.configured) return "Платный ключ Gemini не настроен.";
  if (state.model.price.status === "unknown" || state.model.price.estimatedUsd === null) {
    return "Цена этой модели не подтверждена — платный запуск заблокирован.";
  }
  if (!state.status.budget.limitSet) return "Недельный лимит gemini не задан: Система → «Деньги провайдеров».";
  if (state.status.budget.remainingUsd <= 0) return "Недельный бюджет gemini исчерпан.";
  if (!state.confirmed) return "Подтвердите платный запрос галочкой.";
  return null;
}

export function geminiAttachmentError(file: { type: string; size: number; name: string }): string | null {
  if (!GEMINI_ATTACHMENT_TYPES.includes(file.type)) return `${file.name}: панель отправляет только PNG, JPEG и WebP. PDF, аудио и видео не поддержаны.`;
  if (file.size > GEMINI_ATTACHMENT_LIMIT_BYTES) return `${file.name}: больше ${Math.round(GEMINI_ATTACHMENT_LIMIT_BYTES / (1024 * 1024))} МиБ.`;
  return null;
}

export function geminiBudgetLine(status: GeminiPanelStatus | undefined): string {
  if (!status) return "Бюджет провайдера неизвестен.";
  const { limitSet, limitUsd, spentUsd, reservedUsd, remainingUsd } = status.budget;
  if (!limitSet) return "Недельный лимит gemini не задан — платные запросы заблокированы.";
  return `Неделя: лимит ${limitUsd.toFixed(2)} $ · потрачено ${spentUsd.toFixed(4)} $ · в резерве ${reservedUsd.toFixed(4)} $ · осталось ${remainingUsd.toFixed(4)} $`;
}
