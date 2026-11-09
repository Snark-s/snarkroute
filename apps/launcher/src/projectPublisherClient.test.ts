import { expect, it, vi } from "vitest";
vi.mock("./AgentOpsPanel", () => ({ ownerHeaders: vi.fn(async () => ({ "x-snarkroute-owner-session": "owner.test" })) }));
import { changeProjectPublisher, waitForProjectPublisherHealth, type ProjectPublisherStatus } from "./projectPublisherClient";

export const publisherStatus = (changes: Partial<ProjectPublisherStatus> = {}): ProjectPublisherStatus => ({
  ok: true, service: "project-publisher-control", port: 8765, url: "http://127.0.0.1:8765",
  root: "publisher", available: true, running: false, healthy: false, managed: false, external: false, operation: null, ...changes
});

it.each(["start", "stop", "restart"] as const)("sends the existing owner session for %s", async action => {
  const fetcher = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response(JSON.stringify(publisherStatus())));
  await changeProjectPublisher("http://control", action, fetcher);
  expect(fetcher).toHaveBeenCalledWith(`http://control/project-publisher/${action}`, expect.objectContaining({
    method: "POST", headers: { "Content-Type": "application/json", "x-snarkroute-owner-session": "owner.test" }
  }));
});

it("preserves the real HTTP authorization error", async () => {
  const fetcher = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response(JSON.stringify({ ok: false, error: "Owner authorization required" }), { status: 401 }));
  await expect(changeProjectPublisher("http://control", "start", fetcher)).rejects.toThrow("HTTP 401: Owner authorization required");
});

it("requires health rather than just an open port", async () => {
  const fetcher = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response(JSON.stringify(publisherStatus({ running: true, healthy: true }))));
  const result = await waitForProjectPublisherHealth("http://control", publisherStatus({ running: true }), { fetcher, wait: async () => {} });
  expect(result.healthy).toBe(true);
  expect(fetcher).toHaveBeenCalledOnce();
});

it("reports failed startup and health timeout", async () => {
  await expect(waitForProjectPublisherHealth("http://control", publisherStatus({ operation: { id: "1", action: "start", state: "error", error: "Python exited 1" } }))).rejects.toThrow("Python exited 1");
  await expect(waitForProjectPublisherHealth("http://control", publisherStatus(), { timeoutMs: 0 })).rejects.toThrow("/health");
});

it("keeps non-JSON HTTP failures useful", async () => {
  await expect(changeProjectPublisher("http://control", "start", async () => new Response("Unavailable", { status: 503 }))).rejects.toThrow("HTTP 503");
});
