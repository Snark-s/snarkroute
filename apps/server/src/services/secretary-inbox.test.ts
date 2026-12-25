import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { countPending, createSecretaryInboxService, readSecretaryInbox, signedAssertion } from "./secretary-inbox";

describe("secretary inbox", () => {
  it("counts numbered questions without an answer", () => {
    expect(countPending([
      ["1", "2026-10-20", "Шорёк", "Вопрос?", "да / нет", "да"],
      ["2", "2026-10-20", "Фабрика", "Ещё вопрос?", "да / нет"],
      ["3", "2026-10-20", "Раскрутка", "Третий?", "да / нет", "  "],
      ["", "", "", "", "", ""],
      ["заголовок", "", "", "Не вопрос", "", ""]
    ])).toBe(2);
    expect(countPending(undefined)).toBe(0);
  });

  it("does not count questions the agents closed in column G", () => {
    expect(countPending([
      ["51", "2026-10-21", "Фабрика", "Согласовать дизайн?", "да / нет", "", "снято: создано по ошибке, отвечать не нужно"],
      ["45", "2026-10-21", "Фабрика", "Нечем заняться?", "сделал / позже", "", "Исполнено: ответ в №75"],
      ["76", "2026-10-21", "Фабрика", "Открытый вопрос?", "да / нет", "", "Шорёк"]
    ])).toBe(1);
  });

  it("signs a verifiable RS256 assertion and reads the count through the Sheets API", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const assertion = signedAssertion({ client_email: "a@b", private_key: pem }, 1000);
    const [header, claims, signature] = assertion.split(".");
    const verify = createVerify("RSA-SHA256"); verify.update(`${header}.${claims}`);
    expect(verify.verify(publicKey, Buffer.from(signature.replace(/-/g, "+").replace(/_/g, "/"), "base64"))).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "sec-"));
    try {
      const keyPath = join(dir, "key.json");
      writeFileSync(keyPath, JSON.stringify({ client_email: "a@b", private_key: pem }));
      const fetchImpl = (async (url: string) => String(url).includes("oauth2")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }))
        : new Response(JSON.stringify({ values: [["1", "", "", "Q", "", ""], ["2", "", "", "Q", "", "да"]] }))) as unknown as typeof fetch;
      const inbox = await readSecretaryInbox({ fetchImpl, keyPath, now: () => 5_000_000 });
      expect(inbox).toMatchObject({ pending: 1 });
      expect(JSON.stringify(inbox)).not.toContain("PRIVATE KEY");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not hold a list while Google is slow: first says it is loading, later shows the last count with its own time", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 }), dir = mkdtempSync(join(tmpdir(), "sec-"));
    let clock = 5_000_000, release: (() => void) | undefined, slow = true, sheets = 0;
    try {
      const keyPath = join(dir, "key.json");
      writeFileSync(keyPath, JSON.stringify({ client_email: "a@b", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }));
      const fetchImpl = (async (url: string) => {
        if (String(url).includes("oauth2")) return new Response(JSON.stringify({ access_token: "t", expires_in: 36_000 }));
        sheets++; if (slow) await new Promise<void>(done => { release = done; });
        return new Response(JSON.stringify({ values: [["1", "", "", "Q", "", ""]] }));
      }) as unknown as typeof fetch;
      const inbox = createSecretaryInboxService({ fetchImpl, keyPath, now: () => clock });
      expect(await inbox.quick(20)).toMatchObject({ pending: null, error: expect.stringContaining("загружается") });
      while (!release) await new Promise(done => setTimeout(done, 5));
      release(); release = undefined; await new Promise(done => setTimeout(done, 20));
      expect(await inbox.quick(20)).toMatchObject({ pending: 1 });
      const readAt = (await inbox.quick(20)).checkedAt; clock += 120_000;
      const started = Date.now(), known = await inbox.quick(5_000);
      expect(known).toEqual({ pending: 1, checkedAt: readAt }); expect(Date.now() - started).toBeLessThan(1_000);
      while (!release) await new Promise(done => setTimeout(done, 5));
      expect(sheets).toBe(2);
      slow = false; (release as () => void)();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("D-37: replaces the owner's earlier answer only while it is still the one he saw", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 }), dir = mkdtempSync(join(tmpdir(), "sec-")), writes: string[] = [];
    try {
      const keyPath = join(dir, "key.json");
      writeFileSync(keyPath, JSON.stringify({ client_email: "a@b", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }));
      const fetchImpl = (async (url: string, init?: RequestInit) => {
        if (String(url).includes("oauth2")) return new Response(JSON.stringify({ access_token: "t", expires_in: 36_000 }));
        if (init?.method === "PUT") { writes.push(decodeURIComponent(String(url)).split("values/")[1] + " " + init.body); return new Response(JSON.stringify({ updatedCells: 1 })); }
        return new Response(JSON.stringify({ values: [["1", "", "", "Q", "", "x"], ["41", "", "", "Лимит?", "", "500р на два дня"]] }));
      }) as unknown as typeof fetch;
      const inbox = createSecretaryInboxService({ fetchImpl, keyPath });
      await expect(inbox.amend("41", "700 руб на 2 дня", "300р в день")).rejects.toThrow("уже изменили");
      expect(writes).toEqual([]);
      expect((await inbox.amend("41", "700 руб на 2 дня", "500р на два дня")).questions[1].answer).toBe("700 руб на 2 дня");
      expect(writes).toEqual(['Решения!F3?valueInputOption=RAW {"values":[["700 руб на 2 дня"]]}']);
      await expect(inbox.answer("41", "900 руб в день", "Лимит?")).rejects.toThrow("уже ответили");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
