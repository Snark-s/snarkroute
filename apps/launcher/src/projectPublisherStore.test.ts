import { expect, it, vi } from "vitest";
vi.mock("./AgentOpsPanel", () => ({ ownerHeaders: async () => ({}) }));
import { createProjectPublisherStore } from "./projectPublisherStore";
import type { ProjectPublisherStatus } from "./projectPublisherClient";

const stopped: ProjectPublisherStatus = { ok: true, service: "project-publisher-control", port: 8765, url: "http://publisher", root: "publisher", available: true, running: false, healthy: false, managed: false, external: false, operation: null };
const ready = { ...stopped, running: true, healthy: true, managed: true };

it("shares one pending launch and opens only after health", async () => {
  let finish!: (value: ProjectPublisherStatus) => void;
  const open = vi.fn();
  const change = vi.fn(() => new Promise<ProjectPublisherStatus>(resolve => { finish = resolve; }));
  const store = createProjectPublisherStore("control", { read: async () => stopped, change, open });
  const launching = store.start();
  await vi.waitFor(() => expect(change).toHaveBeenCalledOnce());
  await store.start();
  expect(store.getSnapshot().action).toBe("start");
  expect(open).not.toHaveBeenCalled();
  finish(ready);
  await launching;
  expect(open).toHaveBeenCalledOnce(); expect(open).toHaveBeenCalledWith(ready.url);
  expect(store.getSnapshot().status?.healthy).toBe(true);
});

it("keeps the startup error visible across successful status polls and never opens on failure", async () => {
  const open = vi.fn();
  const store = createProjectPublisherStore("control", { read: async () => stopped, change: async () => { throw new Error("HTTP 401: Owner authorization required"); }, open });
  await store.start();
  await store.refresh();
  expect(store.getSnapshot().error).toBe("HTTP 401: Owner authorization required");
  expect(open).not.toHaveBeenCalled();
  expect(store.getSnapshot().action).toBe("");
});

it("opens an already healthy instance without another start", async () => {
  const change = vi.fn(), open = vi.fn();
  const store = createProjectPublisherStore("control", { read: async () => ready, change, open });
  await store.start();
  expect(change).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledWith(ready.url);
});

it("does not open or replace an external process", async () => {
  const change = vi.fn(), open = vi.fn();
  const store = createProjectPublisherStore("control", { read: async () => ({ ...ready, external: true }), change, open });
  await store.start();
  expect(open).not.toHaveBeenCalled();
  expect(change).not.toHaveBeenCalled();
  expect(store.getSnapshot().error).toContain("вне Мастерской");
});

it("propagates stop failures to the same shared state", async () => {
  const store = createProjectPublisherStore("control", { change: async () => { throw new Error("stop failed"); } });
  await store.stop();
  expect(store.getSnapshot().error).toBe("stop failed");
});

it("discards a stale poll that finishes after the launch", async () => {
  let finishPoll!: (value: ProjectPublisherStatus) => void;
  const read = vi.fn().mockImplementationOnce(() => new Promise<ProjectPublisherStatus>(resolve => { finishPoll = resolve; })).mockResolvedValue(stopped);
  const store = createProjectPublisherStore("control", { read, change: async () => ready, open: vi.fn() });
  const polling = store.refresh();
  await store.start();
  finishPoll(stopped);
  await polling;
  expect(store.getSnapshot().status?.healthy).toBe(true);
});

it("does not open when readiness fails after an accepted start", async () => {
  const open = vi.fn();
  const store = createProjectPublisherStore("control", { read: async () => stopped, change: async () => ({ ...stopped, running: true }), waitHealthy: async () => { throw new Error("/health timeout"); }, open });
  await store.start();
  expect(open).not.toHaveBeenCalled();
  expect(store.getSnapshot().error).toBe("/health timeout");
});

it("polls once a minute when idle and every two seconds during a transition, shared by both views", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValueOnce(stopped)
    .mockResolvedValueOnce({ ...stopped, operation: { id: "test", action: "start", state: "starting" } })
    .mockResolvedValue(ready);
  const store = createProjectPublisherStore("control", { read });
  const leaveBar = store.subscribe(() => {});
  const leaveTile = store.subscribe(() => {});
  try {
    await vi.advanceTimersByTimeAsync(59_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    leaveBar();
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.getSnapshot().status?.healthy).toBe(true);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(read).toHaveBeenCalledTimes(3);
    leaveTile();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(read).toHaveBeenCalledTimes(3);
  } finally { leaveBar(); leaveTile(); vi.useRealTimers(); }
});

it("marks an unreachable service as stale without losing the last known status and recovers", async () => {
  const read = vi.fn().mockResolvedValueOnce(ready).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(stopped);
  const store = createProjectPublisherStore("control", { read });
  await store.refresh();
  await store.refresh();
  expect(store.getSnapshot()).toMatchObject({ stale: true, error: "offline", status: ready });
  await store.refresh();
  expect(store.getSnapshot()).toMatchObject({ stale: false, error: "", status: stopped });
});
