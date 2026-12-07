import { describe,expect,it } from "vitest";
import {gatewayCreditFromError} from "./ember-finance";

describe("Ember gateway credit observations",()=>{
  const when=new Date("2026-12-02T10:00:00.000Z");
  it("extracts a specific historical credit observation from an explicit refusal",()=>{
    expect(gatewayCreditFromError(new Error("Error: ERROR: Ember rejected: insufficient site credit: this request may hold up to 68 sub, only 60 sub available"),when))
      .toEqual({required:68,available:60,observedAt:"2026-12-02T10:00:00.000Z"});
  });
  it("preserves negative credit reported by the gateway without treating it as a wallet balance",()=>{
    expect(gatewayCreditFromError(new Error("ERROR: Ember rejected: insufficient site credit: this request may hold up to 65 sub, only -1078 sub available"),when))
      .toEqual({required:65,available:-1078,observedAt:"2026-12-02T10:00:00.000Z"});
  });
  it("does not invent current gateway credit from other kinds of error",()=>{
    expect(gatewayCreditFromError(new Error("Insufficient site credit"),when)).toBeNull();
    expect(gatewayCreditFromError(new Error("HTTP 500"),when)).toBeNull();
    expect(gatewayCreditFromError(new Error("Nothing was charged"),when)).toBeNull();
  });
  it("rejects unsafe numerical values",()=>{
    const text="Ember rejected: insufficient site credit: this request may hold up to 99999999999999999999 sub, only 60 sub available";
    expect(gatewayCreditFromError(text,when)).toBeNull();
    expect(gatewayCreditFromError("Ember rejected: insufficient site credit: this request may hold up to 65 sub, only -99999999999999999999 sub available",when)).toBeNull();
  });
});
