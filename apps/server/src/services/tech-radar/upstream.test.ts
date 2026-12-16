import { describe, expect, it } from "vitest";
import { matchUpstream, upstreamChanges } from "./upstream";
import type { InventoryTool, Source } from "./types";
const host: InventoryTool = {id:"local:studio",name:"Studio",capabilityIds:["music-generation"],evidence:"declared",source:"registry",availability:"unverified",upstreamUrl:"https://github.com/example/studio"};
const source = (text:string,kind:Source["kind"]="readme"):Source => ({id:"x",title:"source",url:"https://github.com/example/studio",kind,text});
const check = (sources:Source[]) => matchUpstream(host,"ACE-Music-V1-Flash",sources,"2026-12-12T00:00:00Z","v1");
describe("installed upstream",()=>{
  it("does not confuse earlier model or a planned feature with shipped support",()=>{
    expect(check([source("Supports ACE-Step 1.5")]).status).toBe("unknown");
    expect(check([source("Planned support for ACE Music V1 Flash")]).status).toBe("announced");
    expect(check([source("Does not support ACE Music V1 Flash")]).status).toBe("unknown");
    expect(check([source("Add support for ACE Music V1 Flash","issues")]).status).toBe("discussed");
  });
  it("finds explicitly supported models and changes only on meaningful state",()=>{
    const before=check([source("Supports ACE-Step 1.5")]);
    const after=check([source("Added support for ACE Music V1 Flash","releases")]);
    expect(after.status).toBe("supported");
    expect(upstreamChanges([before],[after])).toHaveLength(1);
    expect(upstreamChanges([after],[{...after,checkedAt:"later"}])).toEqual([]);
  });
});
