import { describe, it, expect, vi } from "vitest";
import { snarkcomputeStatus } from "./snarkcompute-workshop";
const studio = { id: "Snarks/SnarkCompute", status: "Running", visibility: "private", sdk_type: "docker", hardware: "platform/2v-cpu-16g-mem" };
const tier = { name: studio.hardware, resource_type: "free", supported_sdk_types: ["docker"] };
function mock(s=studio, h=tier) {
  return vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify({success:true,data:String(url).includes("/hardware")?{hardware:[h]}:s}),{status:200})) as unknown as typeof fetch;
}
describe("SnarkCompute control plane", () => {
  it("recognizes running private free tier without enabling dispatch", async () => {
    expect(await snarkcomputeStatus(mock(),"test-only")).toMatchObject({running:true,privateConfirmed:true,freeTierConfirmed:true,dispatchEnabled:false});
  });
  it("fails closed on paid tier", async () => {
    expect(await snarkcomputeStatus(mock(studio,{...tier,resource_type:"paid"}),"test-only")).toMatchObject({freeTierConfirmed:false,dispatchEnabled:false});
  });
  it("fails closed on public Studio", async () => {
    expect(await snarkcomputeStatus(mock({...studio,visibility:"public"}),"test-only")).toMatchObject({privateConfirmed:false,dispatchEnabled:false});
  });
  it("does not call the platform without a credential", async () => {
    const f=mock(); expect(await snarkcomputeStatus(f,"")).toMatchObject({configured:false,dispatchEnabled:false}); expect(f).not.toHaveBeenCalled();
  });
  it("reports network failure without exposing credentials", async () => {
    const f=vi.fn(async()=>{throw Error("test-only")}) as unknown as typeof fetch;
    const s=await snarkcomputeStatus(f,"test-only"); expect(s.dispatchEnabled).toBe(false); expect(JSON.stringify(s)).not.toContain("test-only");
  });
});
