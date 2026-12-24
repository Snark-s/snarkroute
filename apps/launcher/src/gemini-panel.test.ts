import { describe, expect, it } from "vitest";
import {
  AVAILABILITY_LABEL,
  geminiAttachmentError,
  geminiBudgetLine,
  geminiConfirmLabel,
  geminiEstimateLabel,
  geminiFreeModels,
  geminiModelLabel,
  geminiModelName,
  geminiHistory,
  geminiPriceConfirmed,
  geminiPriceLabel,
  geminiRateLabel,
  geminiRunnableModels,
  geminiSubmitBlock,
  GEMINI_MAX_ATTACHMENTS,
  type GeminiPanelModel,
  type GeminiPanelStatus
} from "./gemini-panel";

/** Exactly what /models answers for a confirmed text model: a tariff, and no request priced yet. */
const confirmedPrice = {
  status: "confirmed_official" as const,
  rate: { kind: "tokens" as const, promptUsdPerMTok: 0.75, completionUsdPerMTok: 3.75 },
  estimatedUsd: null, currency: "USD",
  note: "Paid Standard", source: "https://aistudio.google.com/docs/pricing",
  checkedAt: "2026-12-16T00:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z"
};
const unknownPrice = { status: "unknown" as const, rate: null, estimatedUsd: null, currency: "USD", note: "нет цены", source: null, checkedAt: null, expiresAt: null };
const requestEstimate = { estimatedUsd: 0.0123, currency: "USD", allowed: true };

const textModel: GeminiPanelModel = {
  id: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash", methods: ["generateContent"],
  inputModalities: ["text", "image"], outputModalities: ["text"],
  availability: "adapter_supported", availabilityNote: "", verifiedAt: null, price: confirmedPrice
};
const imageModel: GeminiPanelModel = {
  id: "gemini-3-pro-image", displayName: "Gemini 3 Pro Image", methods: ["generateContent"],
  inputModalities: ["text", "image"], outputModalities: ["image"],
  availability: "adapter_supported", availabilityNote: "", verifiedAt: null, price: unknownPrice
};
const discovered: GeminiPanelModel = {
  id: "gemini-embedding-001", displayName: "Embeddings", methods: ["embedContent"],
  inputModalities: [], outputModalities: [], availability: "discovered", availabilityNote: "", verifiedAt: null, price: unknownPrice
};

const status: GeminiPanelStatus = {
  channels: {
    paid: { configured: true, status: "ключ настроен", note: "" },
    free: { selectable: false, status: "недоступен", note: "Бесплатный канал недоступен: нет отдельного ключа" }
  },
  budget: { limitSet: true, limitUsd: 2, spentUsd: 0.1, reservedUsd: 0, remainingUsd: 1.9, weekStart: "2026-12-21T21:00:00.000Z" },
  adapter: { text: { "gemini-3.8-flash": {} }, image: ["gemini-3-pro-image"] }
};
const ready = {
  channel: "paid" as const, prompt: "Привет", model: textModel, confirmed: true, busy: false, status,
  attachments: 0, estimate: requestEstimate, estimatePending: false
};

describe("Gemini panel view: honest availability and price", () => {
  it("labels a model with its confirmed tariff when no request is priced yet", () => {
    expect(AVAILABILITY_LABEL.discovered).toBe("обнаружена");
    expect(geminiModelLabel(textModel)).toBe("Gemini 3.8 Flash — прошлое поколение, быстрая · 0.75/3.75 USD за 1 млн токенов (вход/выход) · подтверждённая цена");
    expect(geminiPriceLabel(unknownPrice)).toBe("цена неизвестна");
    expect(geminiPriceLabel({ ...confirmedPrice, estimatedUsd: 0.0123 })).toBe("0.0123 USD · подтверждённая цена");
    expect(geminiRateLabel({ ...confirmedPrice, status: "owner_confirmed", rate: { kind: "image", perImageUsd: 0.04 } }))
      .toBe("0.0400 USD за изображение · локальная ручная цена");
    expect(geminiRateLabel(unknownPrice)).toBe("цена неизвестна");
  });
  it("says who is answering and offers the newest family first", () => {
    expect(geminiModelName("gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(geminiModelName("gemini-3.1-pro-preview")).toBe("Gemini 3.1 Pro (preview)");
    const all = ["gemini-3.8-flash", "gemini-helium", "gemini-4-neon"].map(id => ({ ...textModel, id }));
    expect(geminiRunnableModels(all, "text").map(model => model.id)).toEqual(["gemini-4-neon", "gemini-helium", "gemini-3.8-flash"]);
  });
  it("tells a confirmed tariff without an estimate apart from an unconfirmed price", () => {
    expect(geminiPriceConfirmed(confirmedPrice)).toBe(true);
    expect(geminiPriceConfirmed(unknownPrice)).toBe(false);
    expect(geminiPriceConfirmed({ ...confirmedPrice, rate: null })).toBe(false);
    expect(geminiEstimateLabel(requestEstimate, false)).toBe("0.0123 USD");
    expect(geminiEstimateLabel(null, true)).toBe("оценка считается…");
    expect(geminiEstimateLabel(null, false)).toBe("оценка не получена");
  });
  it("names a sum in the confirmation only when the server has priced this very request", () => {
    expect(geminiConfirmLabel(requestEstimate, false))
      .toBe("Подтверждаю платный запрос Gemini на оценку 0.0123 USD. Ничего не отправляется без этой галочки.");
    // No invented number while the estimate is still being calculated or was refused.
    expect(geminiConfirmLabel(null, true)).toBe("Стоимость этого запроса ещё считается: подтверждать нечего.");
    expect(geminiConfirmLabel(null, false)).toBe("Стоимость этого запроса не получена: платный запуск заблокирован.");
    expect(geminiConfirmLabel({ ...requestEstimate, estimatedUsd: null }, false))
      .toBe("Стоимость этого запроса не получена: платный запуск заблокирован.");
  });
  it("offers only adapter-supported models for a run, by output modality", () => {
    const all = [textModel, imageModel, discovered];
    expect(geminiRunnableModels(all, "text").map(model => model.id)).toEqual(["gemini-3.8-flash"]);
    expect(geminiRunnableModels(all, "image").map(model => model.id)).toEqual(["gemini-3-pro-image"]);
  });
});

describe("Gemini panel view: a paid run never starts by itself", () => {
  it("allows the run only with a model, a confirmed price, a budget and the owner's checkbox", () => {
    expect(geminiSubmitBlock(ready)).toBeNull();
    expect(geminiSubmitBlock({ ...ready, confirmed: false })).toContain("Подтвердите платный запрос");
    expect(geminiSubmitBlock({ ...ready, prompt: "   " })).toBe("Введите запрос.");
    expect(geminiSubmitBlock({ ...ready, model: undefined })).toContain("Выберите модель");
    expect(geminiSubmitBlock({ ...ready, busy: true })).toContain("уже выполняется");
  });
  it("sends a chat whose confirmed tariff carries no catalog estimate, once the request is priced", () => {
    // The defect this guards: /models answers estimatedUsd=null for a confirmed tariff, which must not read
    // as «цена неизвестна» — the block may only come from a missing estimate of this very request.
    expect(ready.model.price.estimatedUsd).toBeNull();
    expect(geminiSubmitBlock(ready)).toBeNull();
    expect(geminiSubmitBlock({ ...ready, estimate: null })).toContain("Оценка стоимости этого запроса не получена");
    expect(geminiSubmitBlock({ ...ready, estimate: { ...requestEstimate, estimatedUsd: null } })).toContain("не получена");
    expect(geminiSubmitBlock({ ...ready, estimatePending: true })).toContain("Считаю стоимость");
    expect(geminiSubmitBlock({ ...ready, estimate: { estimatedUsd: 5, currency: "USD", allowed: true } }))
      .toContain("Недельного бюджета не хватает: нужно 5.0000 $");
    expect(geminiSubmitBlock({ ...ready, estimate: { ...requestEstimate, allowed: false, reason: "Сервер: лимит не задан." } }))
      .toBe("Сервер: лимит не задан.");
  });
  it("blocks an unknown price, a missing limit and an exhausted week", () => {
    expect(geminiSubmitBlock({ ...ready, model: imageModel })).toContain("Цена этой модели не подтверждена");
    expect(geminiSubmitBlock({ ...ready, status: { ...status, budget: { ...status.budget, limitSet: false } } })).toContain("Деньги провайдеров");
    expect(geminiSubmitBlock({ ...ready, status: { ...status, budget: { ...status.budget, remainingUsd: 0 } } })).toContain("исчерпан");
    expect(geminiSubmitBlock({ ...ready, status: { ...status, channels: { ...status.channels, paid: { configured: false, status: "", note: "" } } } }))
      .toContain("ключ Gemini не настроен");
  });
  it("blocks the paid run while the weekly envelope cannot be read, with the server's own reason", () => {
    const unreadable = { ...status, budget: { ...status.budget, available: false, note: "Недельный конверт провайдера gemini сейчас не читается (служба задач останавливается)." } };
    expect(geminiSubmitBlock({ ...ready, status: unreadable })).toBe(unreadable.budget.note);
    // An unreadable envelope must not be read as a full one even when the numbers look spendable.
    expect(geminiSubmitBlock({ ...ready, status: { ...unreadable, budget: { ...unreadable.budget, limitSet: true, remainingUsd: 2 } } })).toBe(unreadable.budget.note);
    expect(geminiBudgetLine(unreadable)).toBe(unreadable.budget.note);
  });
  it("runs the free channel without a price or a checkbox, for text only", () => {
    expect(geminiSubmitBlock({ ...ready, channel: "free" })).toContain("нет отдельного ключа");
    const accepted = { ...status, channels: { ...status.channels, free: { ...status.channels.free, selectable: true, note: "", models: [{ id: "gemini-helium", displayName: "Helium" }] } } };
    const [model] = geminiFreeModels(accepted); expect(model).toMatchObject({ id: "gemini-helium", outputModalities: ["text"] });
    expect(geminiSubmitBlock({ ...ready, channel: "free", image: true, status: accepted })).toContain("не рисуют");
    expect(geminiSubmitBlock({ ...ready, channel: "free", confirmed: false, estimate: null, model, status: accepted })).toBeNull();
    expect(geminiSubmitBlock({ ...ready, channel: "free", confirmed: false, status: accepted })).toBeNull();
  });
  it("requires an input image for an edit and limits attachments", () => {
    expect(geminiSubmitBlock({ ...ready, requiresAttachment: true })).toContain("приложите исходное изображение");
    expect(geminiSubmitBlock({ ...ready, attachments: GEMINI_MAX_ATTACHMENTS + 1 })).toContain("Не больше 4");
  });
});

describe("Gemini panel view: attachments and budget line", () => {
  it("refuses unsupported media before anything is sent", () => {
    expect(geminiAttachmentError({ type: "image/png", size: 1000, name: "a.png" })).toBeNull();
    expect(geminiAttachmentError({ type: "application/pdf", size: 1000, name: "doc.pdf" })).toContain("PDF, аудио и видео не поддержаны");
    expect(geminiAttachmentError({ type: "video/mp4", size: 10, name: "clip.mp4" })).toContain("только PNG, JPEG и WebP");
    expect(geminiAttachmentError({ type: "image/png", size: 9 * 1024 * 1024, name: "big.png" })).toContain("больше 5 МиБ");
  });
  it("shows the existing weekly envelope, not an invented one", () => {
    expect(geminiBudgetLine(status)).toBe("Неделя: лимит 2.00 $ · потрачено 0.1000 $ · в резерве 0.0000 $ · осталось 1.9000 $");
    expect(geminiBudgetLine({ ...status, budget: { ...status.budget, limitSet: false } })).toContain("не задан");
    expect(geminiBudgetLine(undefined)).toContain("неизвестен");
  });
});

describe("Gemini panel conversation memory", () => {
  const turn = (role: "owner" | "gemini", text: string, channel: "paid" | "free", chat = true) => ({ role, text, channel, chat });
  const turns = [turn("owner", "платный вопрос", "paid"), turn("gemini", "ответ", "paid"), turn("owner", "нарисуй", "paid", false), turn("gemini", "готово", "paid", false),
    turn("owner", "бесплатный", "free"), turn("gemini", "да", "free")];
  it("never carries paid turns to the free channel and skips pictures", () => {
    expect(geminiHistory(turns, "free").map(item => item.text)).toEqual(["бесплатный", "да"]);
    expect(geminiHistory(turns, "paid").map(item => item.text)).toEqual(["платный вопрос", "ответ", "бесплатный", "да"]);
  });
  it("drops the oldest pairs when the conversation grows too long", () => {
    const long = [turn("owner", "a".repeat(20_000), "paid"), turn("gemini", "b", "paid"), turn("owner", "c".repeat(20_000), "paid"), turn("gemini", "d", "paid")];
    expect(geminiHistory(long, "paid").map(item => item.text[0])).toEqual(["c", "d"]);
  });
});
