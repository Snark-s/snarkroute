import { describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "../agent-ops/types";
import { workshopPreflight } from "./agent-ops-tools";

const identity = { id: "mcp:test", kind: "agent", policy: { allowedExecutors: [] } } as unknown as AgentIdentity;

function fixture() {
  const submit = vi.fn(async () => ({ task: { id: "t-1", state: "queued", reason: "Queued" }, deduplicated: false }));
  const ops = {
    catalog: { list: vi.fn(async () => [{ id: "tools:existing", title: "Existing tool" }]) },
    knowledge: { search: vi.fn(async () => [{ path: "docs/example.md" }]), read: vi.fn(async (path: string) => ({ path })) },
    tasks: { refreshExecutorProbes: vi.fn(async () => undefined), probeSnapshot: vi.fn(() => new Map()), submit },
    adapters: [], ledger: { availability: vi.fn(() => ({ usable: false })) }
  };
  return { ops, submit };
}

describe("workshop_preflight", () => {
  it("previews from the real preflight sources without submitting", async () => {
    const { ops, submit } = fixture();
    const result = await workshopPreflight(ops as any, identity, { mode: "preview", goal: "Use an existing Workshop solution" } as any);
    expect(result).toMatchObject({ status: "PREFLIGHT_OK", mode: "preview", submitted: false });
    expect(result).toMatchObject({ capabilities: [{ id: "tools:existing" }] });
    expect(ops.catalog.list).toHaveBeenCalledWith(identity);
    expect(ops.knowledge.read).toHaveBeenCalledWith("docs/WORKSHOP-PASSPORT.md");
    expect(ops.knowledge.read).toHaveBeenCalledWith("docs/decisions/REGISTRY.md");
    expect(submit).not.toHaveBeenCalled();
  });

  it("does not submit when any preflight dependency is unavailable", async () => {
    const { ops, submit } = fixture();
    ops.catalog.list.mockRejectedValueOnce(new Error("bridge offline"));
    const result = await workshopPreflight(ops as any, identity, { mode: "execute", goal: "Do Workshop work", idempotencyKey: "same-request" } as any);
    expect(result).toMatchObject({ status: "PREFLIGHT_UNAVAILABLE", mode: "execute", submitted: false });
    expect(submit).not.toHaveBeenCalled();
  });

  it("submits through the existing task system only after successful preflight", async () => {
    const { ops, submit } = fixture();
    const result = await workshopPreflight(ops as any, identity, { mode: "execute", goal: "Do Workshop work", idempotencyKey: "same-request" } as any);
    expect(result).toMatchObject({ status: "PREFLIGHT_OK", mode: "execute", submitted: true, taskId: "t-1" });
    expect(submit).toHaveBeenCalledOnce();
  });
});
