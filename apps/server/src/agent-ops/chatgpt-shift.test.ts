import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatgptShiftExecutor, createChatgptShift, SHIFT_LEASE_MS, SHIFT_PRESENCE_MS } from "./chatgpt-shift";
import type { AgentTask } from "./types";

const task = (id: string) => ({ id, title: `Задача ${id}`, spec: { goal: "Напиши план" } }) as unknown as AgentTask;
function clock() { let t = Date.parse("2026-11-29T17:00:00Z"); return { now: () => t, advance: (ms: number) => { t += ms; } }; }
const run = (executor: ChatgptShiftExecutor, workdir: string, id = "t-1", signal = new AbortController().signal) =>
  executor.run({ task: task(id), workdir, prompt: "Поручение: составь plan.json", brief: "", env: {}, signal, timeoutMs: 60 * 60_000, maxTurns: 10, log: () => {}, onPid: () => {} });

describe("the ChatGPT shift: the queue puts work on a board, ChatGPT takes it through SnarkBridge", () => {
  it("is available only while a shift has checked in recently", async () => {
    const c = clock(), shift = createChatgptShift({ now: c.now }), executor = new ChatgptShiftExecutor(shift);
    expect((await executor.probe()).authenticated).toBe(false);
    await shift.next("mcp:snarkbridge-chatgpt", 0);
    expect((await executor.probe()).authenticated).toBe(true);
    c.advance(SHIFT_PRESENCE_MS + 1);
    expect((await executor.probe()).authenticated).toBe(false);
    expect(executor.profile).toMatchObject({ kinds: ["analysis", "text"], shell: false, quality: "high", order: 3 });
  });
  it("hands out the ticket, keeps files inside the task folder, and the hand-in settles the attempt", async () => {
    const c = clock(), shift = createChatgptShift({ now: c.now }), dir = mkdtempSync(join(tmpdir(), "shift-"));
    writeFileSync(join(dir, "brief.md"), "исходные данные");
    const outcome = run(new ChatgptShiftExecutor(shift), dir);
    const got: any = await shift.next("mcp:snarkbridge-chatgpt", 1000);
    expect(got.ticket).toMatchObject({ taskId: "t-1", resumed: false });
    expect(got.prompt).toContain("plan.json");
    expect(got.files).toEqual([{ path: "brief.md", bytes: Buffer.byteLength("исходные данные") }]);
    expect((await shift.read(got.ticket.id, "brief.md")).text).toBe("исходные данные");
    await shift.save(got.ticket.id, "out/plan.json", "{\"stages\":[]}");
    expect(readFileSync(join(dir, "out", "plan.json"), "utf8")).toBe("{\"stages\":[]}");
    for (const bad of ["../escape.txt", "C:\\Windows\\x.txt", ".git/config", ""]) await expect(shift.save(got.ticket.id, bad, "x")).rejects.toMatchObject({ code: "bad_path" });
    await expect(shift.done(got.ticket.id, "коротко", "GPT")).rejects.toMatchObject({ code: "bad_summary", status: 400, message: expect.stringContaining("20 символов") });
    expect(shift.board()).toMatchObject([{ id: got.ticket.id, taken: true }]);
    await expect(shift.done(got.ticket.id, "План из трёх этапов лежит в out/plan.json.", "GPT-5.5 Thinking"))
      .resolves.toMatchObject({ handedIn: "t-1" });
    expect(await outcome).toMatchObject({ ok: true, summary: "План из трёх этапов лежит в out/plan.json.", model: "ChatGPT через SnarkBridge (GPT-5.5 Thinking; со слов клиента)", externalEffects: "none" });
    await expect(shift.done(got.ticket.id, "повторная сдача того же билета", "GPT")).rejects.toMatchObject({ code: "no_ticket", status: 404 });
  });
  it("a shift that stopped halfway: after the lease the next shift gets the same ticket with the saved files", async () => {
    const c = clock(), shift = createChatgptShift({ now: c.now }), dir = mkdtempSync(join(tmpdir(), "shift-"));
    void run(new ChatgptShiftExecutor(shift), dir);
    const first: any = await shift.next("mcp:snarkbridge-chatgpt", 1000);
    await shift.save(first.ticket.id, "draft.md", "половина работы");
    expect((await shift.next("mcp:snarkbridge-chatgpt", 0)).ticket).toBeNull(); // still leased to the first shift
    c.advance(SHIFT_LEASE_MS + 1);
    const again: any = await shift.next("mcp:snarkbridge-chatgpt", 0);
    expect(again.ticket).toMatchObject({ id: first.ticket.id, resumed: true });
    expect(again.instructions).toContain("ПРОДОЛЖЕНИЕ");
    expect(again.files.map((f: any) => f.path)).toContain("draft.md");
  });
  it("a stopped task takes its ticket off the board; a refusal fails the attempt", async () => {
    const shift = createChatgptShift(), dir = mkdtempSync(join(tmpdir(), "shift-")), stop = new AbortController();
    const cancelled = run(new ChatgptShiftExecutor(shift), dir, "t-stop", stop.signal);
    stop.abort();
    expect(await cancelled).toMatchObject({ ok: false, failureClass: "cancelled" });
    expect(shift.board()).toEqual([]);
    const refused = run(new ChatgptShiftExecutor(shift), dir, "t-hard");
    const got: any = await shift.next("mcp:snarkbridge-chatgpt", 1000);
    await expect(shift.fail(got.ticket.id, "нужен запуск тестов, у смены его нет")).resolves.toEqual({ returned: "t-hard" });
    expect(await refused).toMatchObject({ ok: false, failureClass: "model_unavailable", message: expect.stringContaining("нужен запуск тестов") });
  });
  it("a ticket that appears while the shift waits is handed out in the same call", async () => {
    const shift = createChatgptShift(), dir = mkdtempSync(join(tmpdir(), "shift-"));
    const waiting = shift.next("mcp:snarkbridge-chatgpt", 2000);
    void run(new ChatgptShiftExecutor(shift), dir, "t-late");
    expect((await waiting as any).ticket).toMatchObject({ taskId: "t-late" });
  });
});
