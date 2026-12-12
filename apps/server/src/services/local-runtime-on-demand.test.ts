import { afterEach, describe, expect, it, vi } from "vitest";
import { clearRegisteredLocalRuntimesForTests, registerLocalRuntimeEndpoint, registerLocalRuntimeController, startableLocalRuntimeForModel } from "./local-runtime-registry";
import { ensureRegisteredLocalModelReady } from "./local-runtime-supervisor";

afterEach(() => clearRegisteredLocalRuntimesForTests());
describe("registered model on-demand startup", () => {
  it("accepts only trusted built-in controllers with an exact endpoint, model and verified installation", () => {
    registerLocalRuntimeEndpoint({id:"test-local", endpoint:"http://127.0.0.1:23456/v1", source:"builtin", modelIds:["verified-model"]});
    const ready = vi.fn((id: string) => id === "verified-model");
    registerLocalRuntimeController("test-local", {start:vi.fn(), status:async()=>({online:false,state:"stopped"}), canStartModel:ready});
    expect(startableLocalRuntimeForModel("http://localhost:23456/v1", "verified-model")?.id).toBe("test-local");
    expect(startableLocalRuntimeForModel("http://127.0.0.1:23457/v1", "verified-model")).toBeUndefined();
    expect(startableLocalRuntimeForModel("http://127.0.0.1:23456/v1", "wrong-model")).toBeUndefined();
    ready.mockReturnValue(false);
    expect(startableLocalRuntimeForModel("http://127.0.0.1:23456/v1", "verified-model")).toBeUndefined();
    registerLocalRuntimeEndpoint({id:"external", endpoint:"http://127.0.0.1:23458/v1", source:"provider-metadata",modelIds:["x"]});
    registerLocalRuntimeController("external", {start:vi.fn(),canStartModel:()=>true});
    expect(startableLocalRuntimeForModel("http://127.0.0.1:23458/v1","x")).toBeUndefined();
  });
  it("starts once, verifies exact model, and refuses a mismatching online runtime", async () => {
    let online=false; let residentModelIds:string[]=[];
    const status=async()=>({online,state:online?"ready" as const:"stopped" as const,residentModelIds});
    const start=vi.fn(async()=>{online=true;residentModelIds=["m"];});
    const ctrl={status,start,canStartModel:(id:string)=>id==="m"};
    const admit=vi.fn(async()=>{await start();});
    await ensureRegisteredLocalModelReady("m",ctrl,admit);
    await ensureRegisteredLocalModelReady("m",ctrl,admit);
    expect(admit).toHaveBeenCalledTimes(1);
    residentModelIds=["other"];
    await expect(ensureRegisteredLocalModelReady("m",ctrl,admit)).rejects.toThrow();
    expect(admit).toHaveBeenCalledTimes(1);
  });
  it("does not run the model when admission rejects or readiness is unverified", async () => {
    const status=async()=>({online:false,state:"stopped" as const});
    const ctrl={status,start:vi.fn(),canStartModel:()=>true};
    await expect(ensureRegisteredLocalModelReady("m",ctrl,async()=>{throw Error("RAM");})).rejects.toThrow("RAM");
    await expect(ensureRegisteredLocalModelReady("m",ctrl,async()=>{})).rejects.toThrow();
  });
});
