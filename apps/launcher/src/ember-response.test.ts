import { describe, it, expect } from "vitest";
import { parseEmberResponse, remainingOutputTokens } from "./ember-response";

describe("Ember response presentation", () => {
  it("hides the model think block while retaining its answer", () => {
    const raw = '=== RESPONSE ===\n<think>Check the Russian greeting.</think>\nПривет!\n=== RECEIPT ===\n{"request_id":"fce4","settlement":{"state":"pending"}}';
    const result = parseEmberResponse(raw);
    expect(result.answer).toBe("Привет!");
    expect(result.thinking).toBe("Check the Russian greeting.");
    expect(result.settlementState).toBe("pending");
    expect(result.requestId).toBe("fce4");
  });
  it("shows real token use without assuming output limit equals actual use", () => {
    const raw = '=== RESPONSE ===\nОтвет\n=== RECEIPT ===\n{"request_id":"abc","settlement":{"state":"pending"}}\n=== USAGE ===\n{"input_tokens":33,"output_tokens":38,"reasoning_tokens":null,"fee_sub":278,"settlement_state":"settled"}';
    expect(parseEmberResponse(raw)).toMatchObject({
      answer:"Ответ", usage:{inputTokens:33,outputTokens:38,totalTokens:71,reasoningTokens:null,feeSub:278}, settlementState:"settled",
    });
  });
  it("preserves user-facing answers without reasoning", () => {
    expect(parseEmberResponse("Чистый ответ")).toMatchObject({answer:"Чистый ответ",thinking:null,usage:null});
  });
  it("collapses an unterminated think block when the output cap is reached", () => {
    const raw = '=== RESPONSE ===\n<think>Reasoning that used every output token...\n"Приходит муж домой,"\n=== RECEIPT ===\n{"request_id":"abc","settlement":{"state":"pending"}}\n=== USAGE ===\n{"input_tokens":41,"output_tokens":128,"reasoning_tokens":null,"fee_sub":653}';
    const parsed = parseEmberResponse(raw);
    expect(parsed.answer).toBe("");
    expect(parsed.thinking).toContain('Reasoning that used every output token');
    expect(parsed.thinking).toContain('Приходит муж домой');
    expect(parsed.thinkingUnclosed).toBe(true);
    expect(parsed.usage).toMatchObject({inputTokens:41, outputTokens:128, totalTokens:169});
    expect(parsed.receiptRaw).toContain('request_id');
  });
  it("keeps text after a closed think block as the user-facing answer", () => {
    const r = parseEmberResponse('=== RESPONSE ===\n<think>Reasoning</think>\nГотовый ответ.');
    expect(r).toMatchObject({thinking: "Reasoning", thinkingUnclosed: false, answer: "Готовый ответ."});
  });
  it("counts remaining output tokens without subtracting input tokens", () => {
    expect(remainingOutputTokens(128, 128)).toBe(0);
    expect(remainingOutputTokens(512, 128)).toBe(384);
    expect(remainingOutputTokens(128, 169)).toBe(0);
    expect(remainingOutputTokens(128, null)).toBeNull();
    expect(remainingOutputTokens(null, 38)).toBeNull();
  });
  it("does not invent usage if trace was absent", () => {
    expect(parseEmberResponse('=== RESPONSE ===\nДа\n=== RECEIPT ===\n{"request_id":"abc","settlement":{"state":"pending"}}'))
      .toMatchObject({answer:"Да",usage:null,settlementState:"pending"});
  });
  it("does not break if receipt contains bad json", () => {
    expect(parseEmberResponse("=== RESPONSE ===\nОтвет\n=== RECEIPT ===\n{bad"))
      .toMatchObject({answer:"Ответ",requestId:null,usage:null});
  });
  it("supports several reasoning sections and multiline responses", () => {
    const out=parseEmberResponse("=== RESPONSE ===\n<think>Part one</think>First line\n<think>Part two</think>\nSecond line");
    expect(out.thinking).toBe("Part one\n\nPart two");
    expect(out.answer).toBe("First line\n\nSecond line");
  });
});
