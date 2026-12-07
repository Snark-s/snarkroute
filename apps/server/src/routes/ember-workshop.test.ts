import { describe, expect, it } from "vitest";
import { validateEmberChat, validateEmberAction, validEmberFinanceAccount, isSafeLocalEmberRejection } from "./ember-workshop";

const ack="I UNDERSTAND EMBER REQUESTS MAY BE PUBLIC";
describe("Ember Workshop testnet input guard",()=>{
  it("distinguishes safe local rejection from uncertain network errors",()=>{
    expect(isSafeLocalEmberRejection("ERROR: Prompt/token cap exceeded\n")).toBe(true);
    expect(isSafeLocalEmberRejection("ERROR: Selected model is not available")).toBe(true);
    expect(isSafeLocalEmberRejection("ERROR: Ember rejected: Prompt/token cap exceeded")).toBe(false);
    expect(isSafeLocalEmberRejection("ERROR: Request timed out")).toBe(false);
  });
  it("accepts two public read-only ledger accounts but rejects fabricated balances",()=>{
    expect(validEmberFinanceAccount({balance:19000,stake:0,address_prefix:"567c90da11c8"})).toBe(true);
    expect(validEmberFinanceAccount({balance:5007,stake:45000,address_prefix:"5866b4fc7ba4"})).toBe(true);
    for(const bad of [
      {balance:-1,stake:0,address_prefix:"567c90da11c8"},
      {balance:1.2,stake:0,address_prefix:"567c90da11c8"},
      {balance:19000,stake:"0",address_prefix:"567c90da11c8"},
      {balance:19000,stake:0,address_prefix:"/etc/passwd"},
      null
    ]) expect(validEmberFinanceAccount(bad)).toBe(false);
  });
  it("accepts only explicit public prompt consent",()=>{
    expect(validateEmberChat({prompt:"Hello public test",maxTokens:32,model:"ember-qwen2.5-1.5b-unified-v1",confirm:ack}))
      .toEqual({prompt:"Hello public test",maxTokens:32,model:"ember-qwen2.5-1.5b-unified-v1"});
    expect(()=>validateEmberChat({prompt:"abc",maxTokens:32,model:"ember-qwen2.5-1.5b-unified-v1"})).toThrow();
  });
  it("denies arbitrary URL, commands, path overrides and unknown fields",()=>{
    for (const bad of [
      {prompt:"abc",maxTokens:32,model:"ember-qwen2.5-1.5b-unified-v1",confirm:ack,url:"http://127.0.0.1"},
      {prompt:"abc",maxTokens:32,model:"ember-qwen2.5-1.5b-unified-v1",confirm:ack,command:"whoami"},
      {prompt:"abc",maxTokens:32,model:"ember-qwen2.5-1.5b-unified-v1",confirm:ack,path:"/etc/passwd"},
      {prompt:"abc",maxTokens:32,confirm:ack,model:"unsafe"},
    ]) expect(()=>validateEmberChat(bad)).toThrow();
  });
  it("rejects empty/oversized prompts, control characters and excessive token limits",()=>{
    for (const prompt of ["","   ","x".repeat(3001),"a\u0001b"]) expect(()=>validateEmberChat({prompt,maxTokens:30,model:"ember-qwen2.5-1.5b-unified-v1",confirm:ack})).toThrow();
    for (const maxTokens of [0,4097,2.5,"100",NaN])expect(()=>validateEmberChat({prompt:"hello",maxTokens,model:"ember-qwen2.5-1.5b-unified-v1",confirm:ack})).toThrow();
  });
  it("accepts the 2048 default and the 4096 ceiling",()=>{
    for (const maxTokens of [2048,4096]) expect(validateEmberChat({prompt:"hello",maxTokens,model:"ember-qwen2.5-1.5b-unified-v1",confirm:ack}).maxTokens).toBe(maxTokens);
  });
  it("rejects legacy or malformed model identifiers",()=>{
    for (const model of ["", "unsafe", "../etc/passwd", "ember-a --fake", "ember-" + "a".repeat(150)])
      expect(()=>validateEmberChat({prompt:"hello",maxTokens:32,model,confirm:ack})).toThrow();
    expect(()=>validateEmberChat({prompt:"hello",maxTokens:32,strong:false,confirm:ack})).toThrow();
  });
  it("allows only explicit one-shot testnet account actions",()=>{
    const init=validateEmberAction("init",{confirm:"CREATE SEPARATE CONSUMER KEY"});
    expect(init[1]).toContain("consumer");
    expect(init[2]).toBe("init");
    expect(validateEmberAction("faucet",{confirm:"CLAIM TESTNET FAUCET ONCE"}).at(-1)).toBe("faucet");
    expect(validateEmberAction("fund",{confirm:"TRANSFER 0.001 TESTNET SPARK"}).at(-1)).toBe("fund");
    expect(validateEmberAction("topup",{confirm:"TRANSFER 1000 TESTNET SUB TO SITE CREDIT"}).at(-1)).toBe("topup");
    expect(()=>validateEmberAction("topup",{confirm:"TRANSFER 0.001 TESTNET SPARK"})).toThrow();
    expect(()=>validateEmberAction("topup",{confirm:"TRANSFER 1000 TESTNET SUB TO SITE CREDIT",amount:10000000})).toThrow();
  });
  it("denies commands not on the action allowlist",()=>{
    for (const action of ["exec","delete","shell","transfer","../../etc/passwd","chat"]) {
      expect(()=>validateEmberAction(action,{confirm:"CREATE SEPARATE CONSUMER KEY"})).toThrow();
    }
    expect(()=>validateEmberAction("fund",{confirm:"TRANSFER 0.001 TESTNET SPARK",amount:90000})).toThrow();
  });
});