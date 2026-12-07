import { describe, expect, it } from "vitest";
import { classifyEmberChatFailure, canResumeAfterTopup } from "./ember-chat-failure";

describe("Ember inference status and safe retry", () => {
  const noCharge = new Error(
    "ERROR: Ember rejected: The inference service is briefly unavailable. Nothing was charged — please try again in a moment."
  );

  it("allows manual retry only on Ember's explicit no-charge rejection", () => {
    expect(classifyEmberChatFailure(noCharge)).toMatchObject({
      kind: "no_charge", canRetry: true, chargeStatus: "Не списано, подтверждено Ember"
    });
  });
  it("recognizes a refused request when prepaid site credit is insufficient", () => {
    const error = new Error("ERROR: Ember rejected: insufficient site credit: this request may hold up to 68 sub, only 60 sub available");
    const result = classifyEmberChatFailure(error);
    expect(result.kind).toBe("insufficient_credit");
    expect(result.canRetry).toBe(false);
    expect(result.chargeStatus).toContain("Не списано");
    expect(result.description).toContain("8 sub");
  });
  it("treats signed negative gateway credit as an explicit refusal, not an unknown charge",()=>{
    const error = new Error("ERROR: Ember rejected: insufficient site credit: this request may hold up to 65 sub, only -1078 sub available");
    const result = classifyEmberChatFailure(error);
    expect(result.kind).toBe("gateway_deficit");
    expect(result.canRetry).toBe(false);
    expect(result.chargeStatus).toContain("Не списано");
    expect(result.description).toContain("1143 sub");
    expect(canResumeAfterTopup(result,"sig","sig",true)).toBe(false);
  });
  it("resumes only the same confirmed insufficient-credit request with consent", () => {
    const failed = classifyEmberChatFailure(new Error("ERROR: Ember rejected: insufficient site credit: this request may hold up to 68 sub, only 60 sub available"));
    expect(canResumeAfterTopup(failed,"signature-a","signature-a",true)).toBe(true);
    expect(canResumeAfterTopup(failed,"signature-a","signature-b",true)).toBe(false);
    expect(canResumeAfterTopup(failed,"signature-a","signature-a",false)).toBe(false);
    expect(canResumeAfterTopup(failed,null,"signature-a",true)).toBe(false);
    expect(canResumeAfterTopup(classifyEmberChatFailure(new Error("Failed to fetch")),"signature-a","signature-a",true)).toBe(false);
  });
  it("does not claim an unknown outcome for a local prompt/token cap error", () => {
    for (const message of ["ERROR: Prompt/token cap exceeded", "Error: ERROR: Prompt/token cap exceeded"]) {
      expect(classifyEmberChatFailure(new Error(message))).toMatchObject({
        kind: "invalid_request", canRetry: false, chargeStatus: "Не списано: запрос не отправлен"
      });
    }
    expect(classifyEmberChatFailure(new Error("ERROR: Ember rejected: Prompt/token cap exceeded"))).toMatchObject({kind:"unknown"});
  });
  it("does not misclassify a vague insufficient-credit error", () => {
    expect(classifyEmberChatFailure(new Error("insufficient site credit"))).toMatchObject({ kind: "unknown" });
  });
  it("does not permit retry on timeout or lost response", () => {
    for (const error of [
      new Error("TimeoutError: signal timed out"),
      new Error("Ember subprocess unavailable; result may be uncertain"),
      new Error("Failed to fetch"),
      new Error("502 Bad Gateway"),
    ]) {
      expect(classifyEmberChatFailure(error)).toMatchObject({
        kind: "unknown", chargeStatus: "Неизвестно", canRetry: false
      });
    }
  });
  it("recognizes the explicit local model check before any paid inference", () => {
    expect(classifyEmberChatFailure(new Error("ERROR: Selected model is not available"))).toMatchObject({
      kind: "not_sent", canRetry: false, chargeStatus: "Не списано: запрос не отправлен"
    });
    expect(classifyEmberChatFailure(new Error("ERROR: Ember rejected: Selected model is not available"))).toMatchObject({
      kind: "unknown", canRetry: false
    });
  });

  it("does not infer no charge from partial or different gateway failures", () => {
    for (const error of [
      new Error("Nothing was charged"),
      new Error("Ember rejected: Selected model is not available"),
      new Error("The inference service is briefly unavailable"),
      new Error("Ember rejected: The inference service is briefly unavailable. Could not verify charge"),
      new Error("Ember rejected: Nothing was charged"),
    ]) expect(classifyEmberChatFailure(error).canRetry).toBe(false);
  });
  it("treats authentication rejection separately from an unknown network outcome", () => {
    expect(classifyEmberChatFailure(new Error("Owner session required"), true))
      .toMatchObject({kind: "login", chargeStatus: "Запрос не отправлен в Ember", canRetry: false});
  });
  it("limits length of upstream error details", () => {
    expect(classifyEmberChatFailure("x".repeat(100000)).technicalDetails).toHaveLength(1600);
  });
});
