import { describe, expect, it } from "vitest";
import { QWEN4_IDLE_UNLOAD_MS, qwen4Args, qwen4MemoryProfile, qwen4MinimumFreeRamMiB, qwen4RamReserveBreached, qwen4ResourceProfileRevision } from "./qwen4-local";

describe("Qwen4 streaming GPU memory profile", () => {
  it("streams compute weights to GPU and keeps lazy PLE separately mapped, with 8192 context and unchanged weights", () => {
    const a = qwen4Args("8095", {});
    for (const [k,v] of [["--fit","off"],["--gpu-layers","all"],["--override-tensor","per_layer_token_embd=CPU"],["--load-mode","none"],["--lazy-mode","on"],["--batch-size","512"],["--ubatch-size","128"],["--cache-ram","0"],["-c","8192"]]) {
      expect(a[a.indexOf(k)+1]).toBe(v);
    }
    expect(a[a.indexOf("-m")+1]).toBe("Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf");
  });
  it("unloads after ten idle minutes", () => {
    expect(QWEN4_IDLE_UNLOAD_MS).toBe(600_000);
  });
  it("retains the system reserve and leaves a rollback profile", () => {
    expect(qwen4MemoryProfile({}).ramMiB).toBe(4096);
    expect(qwen4MinimumFreeRamMiB(4096, {})).toBe(8192);
    expect(qwen4MinimumFreeRamMiB(8192, {})).toBe(12288);
    expect(qwen4MinimumFreeRamMiB(0, {})).toBe(8192);
    expect(qwen4RamReserveBreached(4300,4096)).toBe(true);
    expect(qwen4RamReserveBreached(8447,8192)).toBe(true);
    const mapped={QWEN4_MEMORY_PROFILE:"mapped-gpu"};
    expect(qwen4MemoryProfile({}).name).toBe("stream-gpu");
    const a=qwen4Args("8095",mapped);
    expect(a[a.indexOf("--load-mode")+1]).toBe("mmap");
    expect(a[a.indexOf("-c")+1]).toBe("4096");
    expect(qwen4ResourceProfileRevision({})).not.toBe(qwen4ResourceProfileRevision(mapped));
    const old={QWEN4_MEMORY_PROFILE:"conservative"};
    expect(qwen4MemoryProfile(old).ramMiB).toBe(12288);
    expect(qwen4MinimumFreeRamMiB(4096, old)).toBe(16384);
    expect(qwen4Args("8095",old)).toContain("2048");
    const oldArgs=qwen4Args("8095",old);
    expect(oldArgs[oldArgs.indexOf("-c")+1]).toBe("4096");
    expect(qwen4ResourceProfileRevision({})).not.toBe(qwen4ResourceProfileRevision(old));
    expect(()=>qwen4MemoryProfile({QWEN4_MEMORY_PROFILE:"unknown"})).toThrow();
  });
});
