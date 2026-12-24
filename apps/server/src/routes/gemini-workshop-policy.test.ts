import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { geminiChatPrompt, validateGeminiHistory,
  classifyGeminiModels,
  estimateGeminiTextUsd,
  geminiAttachmentTokens,
  geminiBudgetUnavailable,
  geminiBudgetView,
  geminiFreeChannelState,
  geminiKeySeparation,
  geminiPriceConfirmed,
  GEMINI_FREE_KEY_ENV,
  GEMINI_MODALITIES,
  GEMINI_PAID_CONFIRM,
  GEMINI_PAID_KEY_ENV,
  geminiSpendDecision,
  redactGeminiSecrets,
  resolveGeminiChannelKey,
  unknownGeminiPrice,
  validateGeminiAttachments,
  validateGeminiChat,
  validateGeminiImage,
  type GeminiPriceView
} from "./gemini-workshop-policy";

const PAID_KEY = "AIzaPaidWorkingKey0000000000";
const FREE_KEY = "AIzaFreeProjectKey1111111111";
const officialRate = { kind: "tokens" as const, promptUsdPerMTok: 0.75, completionUsdPerMTok: 3.75 };
/** A model tariff as the catalog reports it: confirmed, but with no request priced yet. */
const listedPrice: GeminiPriceView = {
  status: "confirmed_official", rate: officialRate, estimatedUsd: null, currency: "USD",
  note: "Paid Standard, проверено 16.12.2026", source: "https://aistudio.google.com/docs/pricing",
  checkedAt: "2026-12-16T00:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z"
};
const officialPrice: GeminiPriceView = {
  status: "confirmed_official", rate: officialRate, estimatedUsd: 0.004, currency: "USD",
  note: "Paid Standard, проверено 16.12.2026", source: "https://aistudio.google.com/docs/pricing",
  checkedAt: "2026-12-16T00:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z"
};

describe("Gemini panel: key separation", () => {
  it("reports only the shape of the two keys, never a value", () => {
    const state = geminiKeySeparation({ [GEMINI_PAID_KEY_ENV]: PAID_KEY, [GEMINI_FREE_KEY_ENV]: FREE_KEY });
    expect(state).toEqual({ paidConfigured: true, freeConfigured: true, separate: true });
    expect(JSON.stringify(state)).not.toContain("AIza");
  });
  it("uses the paid key only for the paid channel", () => {
    expect(resolveGeminiChannelKey("paid", { [GEMINI_PAID_KEY_ENV]: PAID_KEY })).toEqual({ envVar: GEMINI_PAID_KEY_ENV, token: PAID_KEY });
    expect(resolveGeminiChannelKey("free", { [GEMINI_PAID_KEY_ENV]: PAID_KEY, [GEMINI_FREE_KEY_ENV]: FREE_KEY }))
      .toEqual({ envVar: GEMINI_FREE_KEY_ENV, token: FREE_KEY });
  });
  it("never falls back to the paid key when the free key is missing or identical", () => {
    expect(() => resolveGeminiChannelKey("free", { [GEMINI_PAID_KEY_ENV]: PAID_KEY })).toThrow(/отдельный ключ проекта без billing/);
    expect(() => resolveGeminiChannelKey("free", { [GEMINI_PAID_KEY_ENV]: PAID_KEY, [GEMINI_FREE_KEY_ENV]: PAID_KEY }))
      .toThrow(/не может работать на платном ключе/);
    expect(() => resolveGeminiChannelKey("free", { [GEMINI_PAID_KEY_ENV]: PAID_KEY, [GEMINI_FREE_KEY_ENV]: "   " })).toThrow();
  });
  it("refuses the paid channel without a configured key instead of inventing one", () => {
    expect(() => resolveGeminiChannelKey("paid", {})).toThrow(/Платный ключ Gemini не настроен/);
  });
});

describe("Gemini panel: the free channel", () => {
  const env = { [GEMINI_PAID_KEY_ENV]: PAID_KEY, [GEMINI_FREE_KEY_ENV]: FREE_KEY }, models = [{ id: "gemini-helium", displayName: "Gemini Helium" }];
  it("is offered with a separate key and models the free project sees", () => {
    expect(geminiFreeChannelState(models, env)).toMatchObject({ selectable: true, models, note: expect.stringContaining("для обучения") });
  });
  it("stays off without them, names the reason and never offers a paid way round", () => {
    for (const [list, keys, why] of [[models, { [GEMINI_PAID_KEY_ENV]: PAID_KEY }, "нет отдельного ключа"], [models, { [GEMINI_PAID_KEY_ENV]: PAID_KEY, [GEMINI_FREE_KEY_ENV]: PAID_KEY }, "совпадает с платным"], [[], env, "не показал бесплатных моделей"]] as const) {
      const view = geminiFreeChannelState([...list], keys);
      expect(view).toMatchObject({ selectable: false, models: [], status: "недоступен" });
      expect(view.note).toContain(why); expect(view.note).toContain("Платного запасного пути"); expect(JSON.stringify(view)).not.toContain("AIza");
    }
  });
});

describe("Gemini panel: unknown pricing blocks a paid call", () => {
  const base = { channel: "paid" as const, remainingUsd: 2, limitSet: true, confirm: GEMINI_PAID_CONFIRM };
  it("allows a confirmed estimate inside the weekly envelope", () => {
    expect(geminiSpendDecision({ ...base, price: officialPrice })).toEqual({ allowed: true, reserveUsd: 0.004 });
  });
  it("refuses an unknown or non-positive price without guessing", () => {
    expect(geminiSpendDecision({ ...base, price: unknownGeminiPrice("Цена изображения не подтверждена.") }))
      .toMatchObject({ allowed: false, reserveUsd: 0, reason: expect.stringContaining("не подтверждена") });
    expect(geminiSpendDecision({ ...base, price: { ...officialPrice, estimatedUsd: 0 } }).allowed).toBe(false);
  });
  it("tells a confirmed tariff without an estimate apart from an unconfirmed price", () => {
    // The catalog reports the tariff with no request priced yet: that is not «цена неизвестна»…
    expect(geminiPriceConfirmed(listedPrice)).toBe(true);
    expect(geminiPriceConfirmed(unknownGeminiPrice("нет цены"))).toBe(false);
    expect(geminiPriceConfirmed({ ...officialPrice, rate: null })).toBe(false);
    // …but a paid run still needs the estimate of this very request, with its own distinct reason.
    expect(geminiSpendDecision({ ...base, price: listedPrice }))
      .toMatchObject({ allowed: false, reserveUsd: 0, reason: expect.stringContaining("не рассчитана") });
    expect(geminiSpendDecision({ ...base, price: { ...officialPrice, estimatedUsd: 0.004 } }))
      .toEqual({ allowed: true, reserveUsd: 0.004 });
  });
  it("refuses without a weekly limit and when the estimate exceeds what is left", () => {
    expect(geminiSpendDecision({ ...base, limitSet: false, price: officialPrice }))
      .toMatchObject({ allowed: false, reason: expect.stringContaining("Деньги провайдеров") });
    expect(geminiSpendDecision({ ...base, remainingUsd: 0.001, price: officialPrice }))
      .toMatchObject({ allowed: false, reason: expect.stringContaining("0.0040 $") });
  });
  it("never spends on the free channel", () => {
    expect(geminiSpendDecision({ channel: "free", price: unknownGeminiPrice("нет цены"), remainingUsd: 0, limitSet: false }))
      .toEqual({ allowed: true, reserveUsd: 0 });
  });
  it("estimates an upper bound that covers prompt, attachments and the output cap", () => {
    const usd = estimateGeminiTextUsd({ prompt: 1 / 1e6, completion: 10 / 1e6 }, { promptChars: 400, imageCount: 1, maxOutputTokens: 1000 });
    expect(usd).toBeCloseTo((200 + 1600) / 1e6 + (1000 * 10) / 1e6, 10);
    expect(estimateGeminiTextUsd({ prompt: 1 / 1e6, completion: 1 / 1e6 }, { promptChars: 0, imageCount: 0, maxOutputTokens: 1 })).toBeGreaterThan(0);
  });
});

describe("Gemini panel: an unreadable weekly envelope blocks spending but not the page", () => {
  it("reports the envelope as unknown instead of pretending it is zero or unlimited", () => {
    const view = geminiBudgetUnavailable("Служба задач останавливается.");
    expect(view).toMatchObject({ available: false, limitSet: false, limitUsd: 0, spentUsd: 0, reservedUsd: 0, remainingUsd: 0, weekStart: null });
    expect(view.note).toContain("Служба задач останавливается.");
    expect(view.note).toContain("не читается");
  });
  it("keeps the real numbers when the envelope answers", () => {
    const view = geminiBudgetView({ weekStart: "2026-12-21", providers: [{ provider: "gemini", limit: 2, limitUsd: 2, spentUsd: 0.5, reservedUsd: 0.1, remainingUsd: 1.4 }] });
    expect(view).toMatchObject({ available: true, limitSet: true, limitUsd: 2, spentUsd: 0.5, reservedUsd: 0.1, remainingUsd: 1.4, weekStart: "2026-12-21" });
    expect(view.note).toBe("");
  });
  it("treats a missing provider row as a limit that is not set, not as free money", () => {
    const view = geminiBudgetView({ weekStart: "2026-12-21", providers: [] });
    expect(view).toMatchObject({ available: true, limitSet: false, remainingUsd: 0 });
  });
  it("refuses a paid request while the envelope cannot be read, even with a confirmed price and a limit", () => {
    const decision = geminiSpendDecision({
      channel: "paid", price: officialPrice, remainingUsd: 2, limitSet: true, budgetAvailable: false, confirm: GEMINI_PAID_CONFIRM
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reserveUsd).toBe(0);
    expect(decision.reason).toContain("конверт");
  });
  it("still allows a paid request when the envelope is readable", () => {
    expect(geminiSpendDecision({ channel: "paid", price: officialPrice, remainingUsd: 2, limitSet: true, budgetAvailable: true, confirm: GEMINI_PAID_CONFIRM }))
      .toMatchObject({ allowed: true, reserveUsd: officialPrice.estimatedUsd });
  });
});

describe("Gemini panel: no automatic generation", () => {
  const price = officialPrice;
  it("requires the owner's confirmation phrase in the same request", () => {
    for (const confirm of [undefined, "", "да", "yes", GEMINI_PAID_CONFIRM.toLowerCase()]) {
      expect(geminiSpendDecision({ channel: "paid", price, remainingUsd: 2, limitSet: true, confirm }))
        .toMatchObject({ allowed: false, reason: expect.stringContaining("явному подтверждению") });
    }
    expect(geminiSpendDecision({ channel: "paid", price, remainingUsd: 2, limitSet: true, confirm: GEMINI_PAID_CONFIRM }).allowed).toBe(true);
  });
});

describe("Gemini panel: honest availability", () => {
  const raw = [
    { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-3-pro-image", displayName: "Gemini 3 Pro Image", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-embedding-001", displayName: "Embeddings", supportedGenerationMethods: ["embedContent"] }
  ];
  const catalog = [
    { providerModelId: "gemini-3.8-flash", capabilities: ["text.generate"], inputTypes: ["text", "image"], outputTypes: ["text"] },
    { providerModelId: "gemini-3-pro-image", capabilities: ["image.generate"], inputTypes: ["text", "image"], outputTypes: ["image"] }
  ];
  it("separates discovered, adapter-supported and verified", () => {
    const rows = classifyGeminiModels(raw, catalog, { "gemini-3.8-flash": officialPrice }, { "gemini-3.8-flash": "2026-12-22T10:00:00.000Z" });
    expect(rows.map(row => [row.id, row.availability])).toEqual([
      ["gemini-3.8-flash", "verified"],
      ["gemini-3-pro-image", "adapter_supported"],
      ["gemini-embedding-001", "discovered"]
    ]);
    expect(rows[2].availabilityNote).toContain("не означает");
    expect(rows[0].verifiedAt).toBe("2026-12-22T10:00:00.000Z");
  });
  it("keeps the raw Google methods and marks an unpriced model as unknown", () => {
    const rows = classifyGeminiModels(raw, catalog, { "gemini-3.8-flash": listedPrice });
    // A listed model carries its confirmed tariff even with no request priced: no false «цена неизвестна».
    expect(rows[0].price).toMatchObject({ status: "confirmed_official", rate: officialRate, estimatedUsd: null });
    expect(geminiPriceConfirmed(rows[0].price)).toBe(true);
    expect(rows[2].methods).toEqual(["embedContent"]);
    expect(rows[1].price.status).toBe("unknown");
    expect(rows[1].price.estimatedUsd).toBeNull();
    expect(rows[2].price.note).toContain("не поддержана адаптером");
    expect(rows.every(row => row.availability !== "verified")).toBe(true);
  });
  it("declares unimplemented modalities unsupported instead of promising them", () => {
    const unsupported = GEMINI_MODALITIES.filter(item => item.status === "unsupported").map(item => item.id);
    expect(unsupported).toEqual(["tts"]);
    expect(GEMINI_MODALITIES.filter(item => item.status === "supported").map(item => item.id)).toEqual(["text", "image_in", "image_out", "pdf", "audio", "video"]);
  });
});

describe("Gemini panel: a file is priced before it is sent", () => {
  const file = (mimeType: string, data: Buffer) => ({ mimeType, dataBase64: data.toString("base64"), bytes: data.length });
  it("counts PDF pages, plain and inside a compressed object stream", () => {
    const plain = Buffer.from("%PDF-1.7 << /Type /Pages /Count 3 >> << /Type /Page >>", "latin1");
    expect(geminiAttachmentTokens(file("application/pdf", plain))).toBe(3 * 1100);
    const packed = Buffer.concat([Buffer.from("<< /Type /ObjStm >>\nstream\n", "latin1"), deflateSync("<< /Type /Pages /Count 40 >>"), Buffer.from("\nendstream", "latin1")]);
    expect(geminiAttachmentTokens(file("application/pdf", packed))).toBe(40 * 1100);
  });
  it("reads the length of an MP4 and assumes a long clip when it cannot", () => {
    const header = Buffer.alloc(40);
    header.write("mvhd", 4, "latin1");
    header.writeUInt32BE(1000, 20);
    header.writeUInt32BE(10_000, 24);
    expect(geminiAttachmentTokens(file("video/mp4", header))).toBe(10 * 300);
    expect(geminiAttachmentTokens(file("video/webm", Buffer.alloc(125_000)))).toBe(10 * 300);
  });
});

describe("Gemini panel: attachments only from an explicit choice", () => {
  const png = "data:image/png;base64," + Buffer.from("png-bytes").toString("base64");
  it("accepts inline data URIs of allowed image types", () => {
    expect(validateGeminiAttachments([png])).toEqual([{ mimeType: "image/png", dataBase64: png.split(",")[1], bytes: 9 }]);
    expect(validateGeminiAttachments(undefined)).toEqual([]);
  });
  it("refuses local paths, URLs and unsupported media", () => {
    for (const bad of ["Y:/Работа/секрет.png", "/etc/passwd", "\\\\server\\share\\a.png", "file:///c:/a.png", "https://example.com/a.png", "C:\\Users\\serge\\a.png"]) {
      expect(() => validateGeminiAttachments([bad])).toThrow();
    }
    expect(() => validateGeminiAttachments(["data:application/msword;base64,AAAA"])).toThrow(/не прочтёт/);
    expect(() => validateGeminiAttachments(["data:application/pdf;base64,JVBER"], 4, true)).toThrow(/PNG, JPEG и WebP/);
    expect(validateGeminiAttachments(["data:audio/mpeg;base64,AAAA"])[0]!.mimeType).toBe("audio/mpeg");
    expect(() => validateGeminiAttachments([png, png, png, png, png])).toThrow(/Не больше 4/);
    expect(() => validateGeminiAttachments(png as unknown)).toThrow();
  });
  it("refuses an oversized attachment", () => {
    const huge = "data:video/mp4;base64," + "A".repeat(28 * 1024 * 1024);
    expect(() => validateGeminiAttachments([huge])).toThrow(/больше/);
  });
});

describe("Gemini panel: request validation", () => {
  it("accepts a well-formed chat request", () => {
    expect(validateGeminiChat({ channel: "paid", model: "gemini-3.8-flash", prompt: "Привет", maxTokens: 512, confirm: GEMINI_PAID_CONFIRM }))
      .toEqual({ channel: "paid", model: "gemini-3.8-flash", prompt: "Привет", history: [], maxTokens: 512, attachments: [], confirm: GEMINI_PAID_CONFIRM });
  });
  it("rejects unknown fields, bad models, empty prompts and token limits", () => {
    for (const bad of [
      { channel: "paid", model: "gemini-3.8-flash", prompt: "hi", maxTokens: 1, path: "Y:/a.png" },
      { channel: "paid", model: "gemini-3.8-flash", prompt: "hi", maxTokens: 1, url: "http://127.0.0.1" },
      { channel: "both", model: "gemini-3.8-flash", prompt: "hi", maxTokens: 1 },
      { channel: "paid", model: "../../etc/passwd", prompt: "hi", maxTokens: 1 },
      { channel: "paid", model: "gpt-4o", prompt: "hi", maxTokens: 1 },
      { channel: "paid", model: "gemini-3.8-flash", prompt: "   ", maxTokens: 1 },
      { channel: "paid", model: "gemini-3.8-flash", prompt: "x".repeat(8001), maxTokens: 1 },
      { channel: "paid", model: "gemini-3.8-flash", prompt: "hi", maxTokens: 0 },
      { channel: "paid", model: "gemini-3.8-flash", prompt: "hi", maxTokens: 4097 },
      { channel: "paid", model: "gemini-3.8-flash", prompt: "hi", maxTokens: 2.5 },
      null,
      []
    ]) expect(() => validateGeminiChat(bad)).toThrow();
  });
  it("validates image parameters from a fixed list", () => {
    expect(validateGeminiImage({ channel: "paid", model: "gemini-3-pro-image", prompt: "кот", aspectRatio: "16:9", imageSize: "2K", confirm: GEMINI_PAID_CONFIRM }))
      .toMatchObject({ aspectRatio: "16:9", imageSize: "2K", attachments: [] });
    for (const bad of [
      { channel: "paid", model: "gemini-3-pro-image", prompt: "кот", aspectRatio: "100:1" },
      { channel: "paid", model: "gemini-3-pro-image", prompt: "кот", imageSize: "8K" },
      { channel: "paid", model: "gemini-3-pro-image", prompt: "кот", outputDirectory: "Y:/Работа" }
    ]) expect(() => validateGeminiImage(bad)).toThrow();
  });
});

describe("Gemini panel: no secret ever leaves the server", () => {
  it("removes the configured keys and Google key patterns from provider errors", () => {
    const message = `Gemini request failed (400): {"error":{"message":"API key not valid","details":"x-goog-api-key: ${PAID_KEY}"}} https://x?key=${FREE_KEY}`;
    const safe = redactGeminiSecrets(message, [PAID_KEY, FREE_KEY]);
    expect(safe).not.toContain(PAID_KEY);
    expect(safe).not.toContain(FREE_KEY);
    expect(safe).toContain("[скрыто]");
    expect(safe).toContain("API key not valid");
  });
  it("redacts an unknown key shape and keeps the message short", () => {
    expect(redactGeminiSecrets("key=AIzaSyUnknownKeyValue12345 failed", [])).not.toContain("AIzaSyUnknownKeyValue12345");
    expect(redactGeminiSecrets("x".repeat(5000), []).length).toBe(2000);
    expect(redactGeminiSecrets(undefined, [PAID_KEY])).toBe("");
  });
});

describe("Gemini conversation memory", () => {
  it("sends the question alone at the start and a transcript afterwards", () => {
    expect(geminiChatPrompt({ prompt: "Привет" })).toBe("Привет");
    const text = geminiChatPrompt({ prompt: "а теперь?", history: [{ role: "user", text: "раз" }, { role: "model", text: "два" }] });
    expect(text).toContain("[Пользователь]: раз");
    expect(text).toContain("[Ты]: два");
    expect(text.endsWith("а теперь?")).toBe(true);
  });
  it("refuses an oversized or malformed history", () => {
    expect(() => validateGeminiHistory([{ role: "system", text: "x" }])).toThrow();
    expect(() => validateGeminiHistory([{ role: "user", text: "x".repeat(32_001) }])).toThrow();
  });
});
