import { describe, expect, it } from "vitest";
import { validateEmberChat, validateEmberAction } from "./ember-workshop";

const ack="I UNDERSTAND EMBER REQUESTS MAY BE PUBLIC";
describe("Ember Workshop testnet input guard",()=>{
  it("accepts only explicit public prompt consent",()=>{
    expect(validateEmberChat({prompt:"Hello public test",maxTokens:32,strong:false,confirm:ack}))
      .toEqual({prompt:"Hello public test",maxTokens:32,strong:false});
    expect(()=>validateEmberChat({prompt:"abc",maxTokens:32,strong:false})).toThrow();
  });
  it("denies arbitrary URL, commands, path overrides and unknown fields",()=>{
    for (const bad of [
      {prompt:"abc",maxTokens:32,strong:false,confirm:ack,url:"http://127.0.0.1"},
      {prompt:"abc",maxTokens:32,strong:false,confirm:ack,command:"whoami"},
      {prompt:"abc",maxTokens:32,strong:false,confirm:ack,path:"/etc/passwd"},
      {prompt:"abc",maxTokens:32,strong:false,confirm:ack,model:"unsafe"},
    ]) expect(()=>validateEmberChat(bad)).toThrow();
  });
  it("rejects empty/oversized prompts, control characters and excessive token limits",()=>{
    for (const prompt of ["","   ","x".repeat(3001),"a\u0001b"]) expect(()=>validateEmberChat({prompt,maxTokens:30,strong:false,confirm:ack})).toThrow();
    for (const maxTokens of [0,513,2.5,"100",NaN])expect(()=>validateEmberChat({prompt:"hello",maxTokens,strong:false,confirm:ack})).toThrow();
  });
  it("allows only explicit one-shot testnet account actions",()=>{
    const init=validateEmberAction("init",{confirm:"CREATE SEPARATE CONSUMER KEY"});
    expect(init[1]).toContain("consumer");
    expect(init[2]).toBe("init");
    expect(validateEmberAction("faucet",{confirm:"CLAIM TESTNET FAUCET ONCE"}).at(-1)).toBe("faucet");
    expect(validateEmberAction("fund",{confirm:"TRANSFER 0.001 TESTNET SPARK"}).at(-1)).toBe("fund");
  });
  it("denies commands not on the action allowlist",()=>{
    for (const action of ["exec","delete","shell","transfer","../../etc/passwd","chat"]) {
      expect(()=>validateEmberAction(action,{confirm:"CREATE SEPARATE CONSUMER KEY"})).toThrow();
    }
    expect(()=>validateEmberAction("fund",{confirm:"TRANSFER 0.001 TESTNET SPARK",amount:90000})).toThrow();
  });
});