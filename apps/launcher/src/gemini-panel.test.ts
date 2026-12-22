import { describe, expect, it } from "vitest";
import {
  AVAILABILITY_LABEL,
  geminiAttachmentError,
  geminiBudgetLine,
  geminiModelLabel,
  geminiPriceLabel,
  geminiRunnableModels,
  geminiSubmitBlock,
  GEMINI_MAX_ATTACHMENTS,
  type GeminiPanelModel,
  type GeminiPanelStatus
} from "./gemini-panel";

const confirmedPrice = {
  status: "confirmed_official" as const, estimatedUsd: 0.0123, currency: "USD",
  note: "Paid Standard", source: "https://aistudio.google.com/docs/pricing",
  checkedAt: "2026-12-16T00:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z"
};
const unknownPrice = { status: "unknown" as const, estimatedUsd: null, currency: "USD", note: "нет цены", source: null, checkedAt: null, expiresAt: null };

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
    free: { selectable: false, status: "подключение не завершено", note: "Подключение не завершено: задача t-20261219-bd229c80 не принята", dependencyTask: "t-20261219-bd229c80", dependencyState: "running" }
  },
  budget: { limitSet: true, limitUsd: 2, spentUsd: 0.1, reservedUsd: 0, remainingUsd: 1.9, weekStart: "2026-12-21T21:00:00.000Z" },
  adapter: { text: { "gemini-3.8-flash": {} }, image: ["gemini-3-pro-image"] }
};
const ready = { channel: "paid" as const, prompt: "Привет", model: textModel, confirmed: true, busy: false, status, attachments: 0 };

describe("Gemini panel view: honest availability and price", () => {
  it("labels a model with its availability and price state", () => {
    expect(AVAILABILITY_LABEL.discovered).toBe("обнаружена");
    expect(geminiModelLabel(textModel)).toBe("gemini-3.8-flash · поддержана адаптером · 0.0123 USD · подтверждённая цена");
    expect(geminiPriceLabel(unknownPrice)).toBe("цена неизвестна");
    expect(geminiPriceLabel({ ...confirmedPrice, status: "owner_confirmed" })).toContain("локальная ручная цена");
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
  it("blocks an unknown price, a missing limit and an exhausted week", () => {
    expect(geminiSubmitBlock({ ...ready, model: imageModel })).toContain("Цена этой модели не подтверждена");
    expect(geminiSubmitBlock({ ...ready, status: { ...status, budget: { ...status.budget, limitSet: false } } })).toContain("Деньги провайдеров");
    expect(geminiSubmitBlock({ ...ready, status: { ...status, budget: { ...status.budget, remainingUsd: 0 } } })).toContain("исчерпан");
    expect(geminiSubmitBlock({ ...ready, status: { ...status, channels: { ...status.channels, paid: { configured: false, status: "", note: "" } } } }))
      .toContain("ключ Gemini не настроен");
  });
  it("keeps the free channel unavailable until its own task is accepted", () => {
    expect(geminiSubmitBlock({ ...ready, channel: "free" })).toContain("t-20261219-bd229c80");
    const accepted = { ...status, channels: { ...status.channels, free: { ...status.channels.free, selectable: true, note: "" } } };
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
