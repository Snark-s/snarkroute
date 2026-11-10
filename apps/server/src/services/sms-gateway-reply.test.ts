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
    await gate.pairOwnerNumber("+79990001122");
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
});
