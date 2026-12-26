import { describe, expect, it, vi } from "vitest";

vi.mock("../agent-ops", () => ({ agentOpsInstance: async () => ({}) }));
vi.mock("./agent-ops", () => ({ resolveHttpIdentity: (_ops: unknown, request: any) => request.headers?.["x-test-owner"] === "yes" ? { kind: "owner" } : { kind: "mcp" } }));
vi.mock("./after-effects", () => ({ isLoopbackAddress: (value: string) => value === "127.0.0.1", isLoopbackHost: (value: string) => value === "localhost" }));

import { isOwner } from "./manifestation";

describe("manifestation owner boundary", () => {
  it("denies non-owner and non-loopback requests, including media callers", async () => {
    expect(await isOwner({ ip: "127.0.0.1", hostname: "localhost", headers: {} } as any)).toBe(false);
    expect(await isOwner({ ip: "10.0.0.2", hostname: "localhost", headers: { "x-test-owner": "yes" } } as any)).toBe(false);
  });

  it("allows only the owner session on loopback", async () => {
    expect(await isOwner({ ip: "127.0.0.1", hostname: "localhost", headers: { "x-test-owner": "yes" } } as any)).toBe(true);
  });
});
