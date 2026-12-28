import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkshopResource, WorkshopHttpError, dataMessages, humanError } from "./workshopResource";
import { ownerPrompt } from "./ownerSession";

describe("shared Workshop data", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("combines subscribers and skips overlapping refreshes", async () => {
    let finish: (value: string) => void = () => {};
    const load = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const source = new WorkshopResource(load);
    const first = source.subscribe(() => {}, () => 3000);
    const second = source.subscribe(() => {}, () => 5000);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(load).toHaveBeenCalledTimes(1);
    finish("данные");
    await vi.advanceTimersByTimeAsync(2999);
    expect(source.getSnapshot()).toMatchObject({ state: "ready", value: "данные" });
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    first();
    second();
  });

  it("cancels a request after the last subscriber leaves and restarts on return", async () => {
    const signals: AbortSignal[] = [];
    const load = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
      if (signals.length > 1) return [];
      return new Promise<unknown[]>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const source = new WorkshopResource(load, items => !items.length);
    const stop = source.subscribe(() => {}, () => 3000);
    await vi.advanceTimersByTimeAsync(1);
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signals[0].aborted).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    const close = source.subscribe(() => {}, () => 3000);
    await vi.advanceTimersByTimeAsync(1);
    expect(source.getSnapshot().state).toBe("empty");
    close();
  });

  it("keeps the last observation during a disruption and backs off between failures", async () => {
    const load = vi.fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new WorkshopHttpError(503, "недоступно"))
      .mockRejectedValueOnce(new WorkshopHttpError(503, "недоступно"))
      .mockResolvedValueOnce({ count: 2 });
    const source = new WorkshopResource(load);
    const stop = source.subscribe(() => {}, () => 5000);
    await vi.advanceTimersByTimeAsync(1);
    const first = source.getSnapshot().updatedAt;
    await vi.advanceTimersByTimeAsync(5000);
    expect(source.getSnapshot()).toMatchObject({ state: "stale", updatedAt: first, value: { count: 1 } });
    await vi.advanceTimersByTimeAsync(9998);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(3);
    source.invalidate();
    await vi.advanceTimersByTimeAsync(1);
    expect(source.getSnapshot()).toMatchObject({ state: "ready", value: { count: 2 } });
    stop();
  });

  it("names every state before, during and after a read", async () => {
    let settle: { resolve: (value: string[]) => void; reject: (error: unknown) => void } | undefined;
    const load = vi.fn(() => new Promise<string[]>((resolve, reject) => { settle = { resolve, reject }; }));
    const source = new WorkshopResource(load, items => !items.length);
    expect(source.getSnapshot()).toEqual({ state: "idle" });
    const stop = source.subscribe(() => {}, () => 5000);
    await vi.advanceTimersByTimeAsync(1);
    expect(source.getSnapshot()).toEqual({ state: "loading" });
    for (const [error, state] of [[new WorkshopHttpError(503, "нет"), "unavailable"], [new WorkshopHttpError(429, "нет"), "unavailable"], [new TypeError("Failed to fetch"), "unavailable"], [new WorkshopHttpError(404, "нет"), "error"], [new Error("не JSON"), "error"], [new WorkshopHttpError(401, "нет"), "unauthorized"]] as const) {
      settle!.reject(error); await vi.advanceTimersByTimeAsync(0);
      expect(source.getSnapshot()).toMatchObject({ state, detail: expect.any(String) }); expect(source.getSnapshot().value).toBeUndefined();
      source.invalidate(); await vi.advanceTimersByTimeAsync(1);
    }
    settle!.resolve([]); await vi.advanceTimersByTimeAsync(0);
    expect(source.getSnapshot().state).toBe("empty");
    for (const [state, text] of Object.entries(dataMessages)) if (!["ready", "empty"].includes(state)) expect(text).toMatch(/[а-я]/);
    stop();
  });

  it("keeps the dispatcher in loading state while the server initializes", async () => {
    const source = new WorkshopResource(async () => { throw new WorkshopHttpError(503, "Диспетчер загружается.", "AGENT_OPS_LOADING"); });
    const stop = source.subscribe(() => {}, () => 5000);
    await vi.advanceTimersByTimeAsync(1);
    expect(source.getSnapshot()).toMatchObject({ state: "loading", detail: "Диспетчер загружается." });
    stop();
  });

  it("asks a starting server again every three seconds and shows it as soon as it is ready", async () => {
    let up = false;
    const load = vi.fn(async () => { if (!up) throw new WorkshopHttpError(503, "Диспетчер загружается.", "AGENT_OPS_LOADING"); return "готов"; });
    const source = new WorkshopResource(load), stop = source.subscribe(() => {}, () => 60_000);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(load.mock.calls.length).toBeGreaterThanOrEqual(10);
    up = true;
    await vi.advanceTimersByTimeAsync(3000);
    expect(source.getSnapshot()).toMatchObject({ state: "ready", value: "готов" });
    const calls = load.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(load.mock.calls.length).toBe(calls);
    stop();
  });

  it("does not send a signed-in owner to log in while the server is starting or silent", () => {
    expect(ownerPrompt(true, "loading")).toContain("Входить заново не нужно");
    expect(ownerPrompt(true, "unavailable")).toContain("вход сохранён");
    // A real refusal and a real absence of a session still ask for the login.
    expect(ownerPrompt(true, "unauthorized")).toBeUndefined();
    expect(ownerPrompt(true, "ready")).toBeUndefined();
    expect(ownerPrompt(false, "loading")).toBeUndefined();
  });

  it("tells the owner about a failure in words, and passes our own messages as they are", () => {
    const timeout = Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
    expect([new TypeError("Failed to fetch"), timeout, new Error("HTTP 503"), new Error("HTTP 503: Временный сбой"), new Error("HTTP 403"), "Error: HTTP 404", new Error("Файл занят."), new Error("ENOENT"), undefined].map(item => humanError(item))).toEqual([
      "Нет связи с сервером Мастерской.", "Сервер не ответил вовремя.", "Источник временно недоступен.", "Временный сбой", "Для этого нужны права владельца.", "Этого на сервере нет.", "Файл занят.", "Не получилось. Попробуй ещё раз. (ENOENT)", "Не получилось. Попробуй ещё раз."]);
    expect(humanError(new Error("boom"), "Не удалось сохранить.")).toBe("Не удалось сохранить. (boom)");
  });

  it("discards a cached result when permission is lost", async () => {
    const load = vi.fn().mockResolvedValueOnce(["тест"]).mockRejectedValueOnce(new WorkshopHttpError(403, "доступ закрыт"));
    const source = new WorkshopResource(load);
    const stop = source.subscribe(() => {}, () => 5000);
    await vi.advanceTimersByTimeAsync(5001);
    expect(source.getSnapshot()).toMatchObject({ state: "forbidden" });
    expect(source.getSnapshot().value).toBeUndefined();
    stop();
  });
});
