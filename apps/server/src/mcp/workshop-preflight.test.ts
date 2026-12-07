import { beforeEach, describe, expect, it, vi } from "vitest";

const { startAgentOps, rankExecutors } = vi.hoisted(() => ({
  startAgentOps: vi.fn(),
  rankExecutors: vi.fn(() => [{ executorId: "local_route", tier: "local" }])
}));

vi.mock("../agent-ops", () => ({ startAgentOps }));
vi.mock("../agent-ops/passport", () => ({ passportBriefLine: () => "passport", readPassportVersion: () => "2026-test" }));
vi.mock("../agent-ops/router", () => ({ rankExecutors }));

import { registerAgentOpsTools } from "./agent-ops-tools";

type Handler = (input: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ type: "text"; text: string }> }>;

function preflightHandler(): Handler {
  const handlers = new Map<string, Handler>();
  const server = { registerTool(name: string, _definition: unknown, handler: Handler) { handlers.set(name, handler); } };
  registerAgentOpsTools(server as never, () => ({ id: "agent:test", kind: "agent", policy: {} }) as never);
  return handlers.get("workshop_preflight")!;
}

function parse(result: Awaited<ReturnType<Handler>>) {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

function fakeOps() {
  return {
    catalog: { list: vi.fn().mockImplementation((_identity, input) => Promise.resolve(input.query === "SnarkBridge"
      ? [{ id: "service:bridge", title: "SnarkBridge", status: { available: true }, invoke: { tool: "bridge" } }]
      : [{ id: "tool:existing", title: "Existing solution", status: { available: true }, invoke: { tool: "existing" } }])) },
    knowledge: { search: vi.fn().mockResolvedValue({ query: "test", hits: [{ path: "docs/decisions/REGISTRY.md", heading: "D-01" }], note: "" }) },
    adapters: [],
    ledger: { availability: vi.fn(() => ({ available: true })) },
    tasks: {
      refreshExecutorProbes: vi.fn().mockResolvedValue(undefined),
      probeSnapshot: vi.fn(() => new Map()),
      submit: vi.fn().mockResolvedValue({ task: { id: "task:submitted", state: "queued" }, deduplicated: false })
    }
  };
}

describe("workshop_preflight MCP behavior", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("preview reads live Workshop sources and routing without submitting", async () => {
    const ops = fakeOps();
    startAgentOps.mockResolvedValue(ops);
    const body = parse(await preflightHandler()({ mode: "preview", goal: "find an existing Workshop solution" }));
    expect(body).toMatchObject({ status: "PREFLIGHT_OK", mode: "preview", submitted: false, passportVersion: "2026-test" });
    expect(ops.catalog.list).toHaveBeenCalledTimes(2);
    expect(ops.catalog.list).toHaveBeenCalledWith(expect.anything(), { query: "SnarkBridge", availableOnly: false });
    expect(ops.knowledge.search).toHaveBeenCalledTimes(3);
    expect(ops.knowledge.search).toHaveBeenCalledWith("WORKSHOP-PASSPORT", expect.anything());
    expect(ops.knowledge.search).toHaveBeenCalledWith("decisions REGISTRY owner decisions", expect.anything());
    expect(rankExecutors).toHaveBeenCalledOnce();
    expect(ops.tasks.submit).not.toHaveBeenCalled();
  });

  it("autonomous submits only after the same preflight succeeds", async () => {
    const ops = fakeOps();
    startAgentOps.mockResolvedValue(ops);
    const body = parse(await preflightHandler()({ mode: "autonomous", goal: "execute through the Workshop" }));
    expect(body).toMatchObject({ status: "PREFLIGHT_OK", mode: "autonomous", submitted: true, taskId: "task:submitted" });
    expect(ops.catalog.list.mock.invocationCallOrder[0]).toBeLessThan(ops.tasks.submit.mock.invocationCallOrder[0]);
    expect(ops.knowledge.search.mock.invocationCallOrder[0]).toBeLessThan(ops.tasks.submit.mock.invocationCallOrder[0]);
    expect(rankExecutors.mock.invocationCallOrder[0]).toBeLessThan(ops.tasks.submit.mock.invocationCallOrder[0]);
  });

  it("fails closed with PREFLIGHT_UNAVAILABLE and never submits", async () => {
    const ops = fakeOps();
    ops.catalog.list.mockImplementation((_identity, input) => Promise.resolve(input.query === "SnarkBridge" ? [] : []));
    startAgentOps.mockResolvedValue(ops);
    const result = await preflightHandler()({ mode: "autonomous", goal: "must not bypass preflight" });
    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ code: "PREFLIGHT_UNAVAILABLE", submitted: false });
    expect(ops.tasks.submit).not.toHaveBeenCalled();
  });
});
