import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { SmsGateway } from "./sms-gateway";

describe("Buzha SMS replies stay bound to an owner's existing conversation", () => {
  const directories: string[] = [];
  afterAll(async () => { for (const dir of directories) await rm(dir, { recursive: true, force: true }); });
  it("pairs only a real sender, masks the number, never permits arbitrary recipients or OTP replies", async () => {
    const directory = await mkdtemp(join(tmpdir(), "buzha-sms-")); directories.push(directory);
    const sent: Array<{ url: string; body: any }> = [];
    const fetchImpl = vi.fn(async (url: string, options?: RequestInit) => {
      if (url.endsWith("/message")) {
        sent.push({ url, body: JSON.parse(String(options?.body)) });
        return new Response(JSON.stringify({ id: "accepted" }), { status: 202 });
      }
      return new Response(JSON.stringify([
        { id: "owner-1", sender: "+79990001122", contentPreview: "Привет, Бужа!", createdAt: "2026-11-08T20:00:00Z" },
        { id: "otp-1", sender: "+79990001122", contentPreview: "Код подтверждения 12345", createdAt: "2026-11-08T19:00:00Z" },
        { id: "other-1", sender: "+79995556677", contentPreview: "Привет", createdAt: "2026-11-08T18:00:00Z" }
      ]), { status: 200 });
    });
    const gate = new SmsGateway({ directory, fetchImpl: fetchImpl as never });
    await gate.configure({ url: "http://192.168.0.110:2846", username: "sms", password: "test-secret" });
    await expect(gate.replyToOwner("owner-1", "Ответ")).rejects.toThrow(/не привязан/);
    await expect(gate.pairOwnerNumber("+79991234567")).rejects.toThrow(/Нет входящих SMS/);
    expect((await gate.inbox()).messages.map(m => m.fromOwner)).toEqual([undefined, undefined, undefined]);  // no number bound: unknown
    await gate.pairOwnerNumber("+79990001122");
    // Buzha's watcher gives a task only to SMS she can answer: those from the bound owner number.
    expect(Object.fromEntries((await gate.inbox()).messages.map(m => [m.id, m.fromOwner]))).toEqual({ "owner-1": true, "otp-1": true, "other-1": false });
    expect(await gate.status()).toMatchObject({ ownerNumberConfigured: true, ownerNumberLast4: "1122" });
    expect(JSON.stringify(await gate.status())).not.toContain("+79990001122");
    await expect(gate.replyToOwner("other-1", "Ответ")).rejects.toThrow(/только на недавнюю SMS/);
    await expect(gate.replyToOwner("otp-1", "Ответ")).rejects.toThrow(/кодом подтверждения/);
    await expect(gate.replyToOwner("owner-1", "x".repeat(321))).rejects.toThrow(/320/);
    expect(await gate.replyToOwner("owner-1", "Привет!")).toMatchObject({ accepted: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].body.phoneNumbers).toEqual(["+79990001122"]);
    expect(sent[0].body.textMessage.text).toBe("Привет!");
    expect(sent[0].url).toBe("http://192.168.0.110:2846/message");
  });
  it("answers one incoming SMS once and shows the delivery state read from the phone, without number or text", async () => {
    const directory = await mkdtemp(join(tmpdir(), "buzha-sms-")); directories.push(directory);
    let posts = 0, phone: Response | "offline" = new Response("", { status: 404 });
    const fetchImpl = vi.fn(async (url: string, options?: RequestInit) => {
      if (options?.method === "POST") { posts += 1; return new Response("{}", { status: 202 }); }
      if (url.includes("/message/")) { if (phone === "offline") throw new Error("offline"); return phone.clone(); }
      return new Response(JSON.stringify([{ id: "owner-1", sender: "+79990001122", contentPreview: "Сколько будет 2+2?", createdAt: "2026-11-11T20:00:00Z" },
        { id: "owner-2", sender: "+79990001122", contentPreview: "Ты тут?", createdAt: "2026-11-11T20:01:00Z" },
        { id: "code-1", sender: "+79990001122", contentPreview: "Ваш код: 482913", createdAt: "2026-11-11T20:02:00Z" },
        { id: "code-2", sender: "+79990001122", contentPreview: "Your code is 7741. Do not share it.", createdAt: "2026-11-11T20:03:00Z" }]), { status: 200 });
    });
    const gate = new SmsGateway({ directory, fetchImpl: fetchImpl as never });
    await gate.configure({ url: "http://192.168.0.110:2846", username: "sms", password: "test-secret" });
    await gate.pairOwnerNumber("+79990001122");
    expect((await gate.sent({ messageId: "owner-1" })).replies).toEqual([]);
    const { requestId } = await gate.replyToOwner("owner-1", "Четыре.");
    await expect(gate.replyToOwner("owner-1", "Четыре, конечно.")).rejects.toThrow(/уже отправлялся/);
    await expect(gate.replyToOwner("owner-1", "Четыре.")).rejects.toThrow(/уже отправлялся/);
    expect(posts).toBe(1);
    phone = new Response(JSON.stringify({ id: requestId, state: "Sent", recipients: [{ phoneNumber: "+79990001122", state: "Delivered" }] }), { status: 200 });
    const seen = await gate.sent({ messageId: "owner-1" });
    expect(seen.replies).toEqual([expect.objectContaining({ messageId: "owner-1", requestId, gatewayState: "accepted", phoneState: "Delivered", delivered: true })]);
    expect(JSON.stringify(seen)).not.toMatch(/\+7999|Четыре/);
    phone = new Response(JSON.stringify({ state: "Failed", recipients: [{ state: "Failed", error: "no service" }] }), { status: 200 });
    expect((await gate.sent({ messageId: "owner-1" })).replies[0]).toMatchObject({ delivered: false, phoneState: "Failed", error: "no service" });
    phone = "offline";
    expect((await gate.sent({})).replies[0]).toMatchObject({ delivered: false, phoneState: "phone_unreachable" });
    // Another incoming SMS is a separate conversation turn and may be answered.
    expect(await gate.replyToOwner("owner-2", "Тут.")).toMatchObject({ accepted: true });
    expect(posts).toBe(2);
    await expect(gate.replyToOwner("code-1", "Принято")).rejects.toThrow(/кодом подтверждения/);
    await expect(gate.replyToOwner("code-2", "Ok")).rejects.toThrow(/кодом подтверждения/);
    expect(posts).toBe(2);
  });
});
