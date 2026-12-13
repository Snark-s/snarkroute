import { describe, expect, it } from "vitest";
import { hardReject, OwnerMailDigest, parseVerdicts, markLinks, retryRead, type Letter, type Verdict } from "./digest";

const letter = (uid: number, over: Partial<Letter> = {}): Letter => ({ uid, from: "a@b.c", subject: `Тема ${uid}`, date: "Thu, 03 Dec 2026 10:00:00 +0300", text: "текст [L1]", links: [`https://example.org/${uid}`], ...over });
const verdict = (uid: number, over: Partial<Verdict> = {}): Verdict => ({ uid, kind: "festival", useful: true, title: `Фестиваль ${uid}`, summary: "Подать фильм.", reason: "подходит", filmfreeway: false, country: "Japan", feeUsd: 0, deadline: "2027-01-10", link: 1, picks: [], ...over });

function setup(letters: Letter[], answer: (letters: Letter[]) => string, beforeBatch?: () => void) {
  const saved: Record<string, unknown> = {};
  const reads: number[] = [];
  const digest = new OwnerMailDigest({
    beforeBatch,
    store: { readState: async <T>(name: string, fallback: T) => structuredClone((saved[name] ?? fallback) as T), writeState: async (name, value) => { saved[name] = structuredClone(value); } },
    enabled: () => true, now: () => Date.UTC(2026, 11, 4),
    open: async () => ({ list: async () => [...letters].reverse().slice(0, 50), close: async () => undefined,
      read: async uid => { reads.push(uid); return `текст https://example.org/${uid}`; } }),
    ask: async (_system, prompt) => answer(JSON.parse(prompt.slice(prompt.indexOf("["))) as Letter[])
  });
  return { digest, saved, reads, state: () => saved["owner-mail-digest"] as { seen?: string[]; pending: Array<{ uid: number }>; log: Array<{ uid: number; kept: boolean; reason: string }>; lastError?: string } };
}
const reply = (rows: Verdict[]) => JSON.stringify({ letters: rows });

describe("owner mail digest (owner's rules of 03.12.2026)", () => {
  it("drops Indian festivals and FilmFreeway festivals above $20 whatever the model says", () => {
    expect(hardReject(verdict(1, { country: "India" }), letter(1))).toMatch(/индийский/);
    expect(hardReject(verdict(1, { country: "Индия" }), letter(1))).toMatch(/индийский/);
    expect(hardReject(verdict(1, { country: "Indiana, USA" }), letter(1))).toBeUndefined();
    expect(hardReject(verdict(1, { feeUsd: 25 }), letter(1, { links: ["https://filmfreeway.com/X"] }))).toMatch(/\$25/);
    expect(hardReject(verdict(1, { feeUsd: 20, filmfreeway: true }), letter(1))).toBeUndefined();
    expect(hardReject(verdict(1, { feeUsd: 25 }), letter(1))).toBeUndefined();
    expect(hardReject(verdict(1, { kind: "work", country: "India" }), letter(1))).toBeUndefined();
  });

  it("puts only useful letters into one morning digest, with the letter's own link", async () => {
    const { digest, state } = setup([letter(1), letter(2), letter(3), letter(4)], () => reply([verdict(1), verdict(2, { useful: false }), verdict(3, { country: "India" }), verdict(4, { kind: "work", title: "Заказ", link: 9 })]));
    expect(await digest.run()).toEqual({ read: 4, kept: 2 });
    const morning = await digest.morning();
    expect(morning.lines).toEqual(["Почта, папка SnarkRouter (2):", "• Фестиваль 1 (без взноса, до 2027-01-10) — Подать фильм. https://example.org/1", "• Заказ (до 2027-01-10) — Подать фильм. Письмо «Тема 4»"]);
    expect((await digest.morning()).lines).toHaveLength(3); // not delivered yet
    await morning.delivered();
    expect((await digest.morning()).lines).toEqual([]);
    expect(state().log.map(entry => entry.kept)).toEqual([true, false, false, true]);
  });

  it("lists the PhilPapers articles that may interest him, each with a short retelling", async () => {
    const { digest } = setup([letter(1, { from: "PhilPapers <noreply@philpapers.org>", subject: "New items in your PhilPapers digest" })], () => reply([verdict(1, {
      kind: "digest", title: "PhilPapers: новые статьи", summary: "Идентичность и сознание ИИ.", link: null,
      picks: [{ title: "A. Author, Continuity of Persons", summary: "Продолжение субъекта через память.", link: 1 }, { title: "B. Author, LLM Beliefs", summary: "Есть ли у моделей убеждения.", link: null }, { title: "", summary: "без названия", link: null }] })]));
    await digest.run();
    expect((await digest.morning()).lines).toEqual(["Почта, папка SnarkRouter (1):", "• PhilPapers: новые статьи (до 2027-01-10) — Идентичность и сознание ИИ. Письмо «New items in your PhilPapers digest»",
      "   – A. Author, Continuity of Persons — Продолжение субъекта через память. https://example.org/1", "   – B. Author, LLM Beliefs — Есть ли у моделей убеждения."]);
  });

  it("does not download the next batch while subscriptions are closed and resumes on the existing schedule", async () => {
    let available = true;
    const headers = Array.from({ length: 12 }, (_, index) => letter(index + 1));
    const { digest, reads, state } = setup(headers, letters => {
      available = false;
      return reply(letters.map(item => verdict(item.uid)));
    }, () => { if (!available) throw new Error("Недоступны обе подписки"); });
    await expect(digest.run()).rejects.toThrow("Недоступны обе подписки");
    expect(reads).toHaveLength(10);
    expect(state().seen).toHaveLength(10);
    await expect(digest.run()).rejects.toThrow("Недоступны обе подписки");
    expect(reads).toHaveLength(10);
    available = true;
    await digest.run();
    expect(reads).toEqual(headers.map(header => header.uid));
    expect(state().seen).toHaveLength(12);
    expect(state().pending).toHaveLength(12);
    expect(state().lastError).toBeUndefined();
    await expect(digest.run()).resolves.toMatchObject({ read: 0 });
  });

  it("keeps the cursor and tells the owner when the letters were not judged", async () => {
    let broken = true;
    const { digest, state } = setup([letter(1), letter(2)], () => broken ? reply([verdict(1)]) : reply([verdict(1), verdict(2)]));
    await expect(digest.run()).rejects.toThrow(/пропустила письмо 2/);
    expect(state().seen ?? []).toEqual([]);
    expect((await digest.morning()).lines[0]).toMatch(/последняя проверка не удалась/);
    broken = false;
    await digest.run();
    expect(state().seen).toHaveLength(2);
    expect((await digest.morning()).lines[0]).toBe("Почта, папка SnarkRouter (2):");
  });

  it("goes through the folder in batches, skips old letters and never reads one twice, even after deletions", async () => {
    const all = [letter(1, { date: "Thu, 01 Oct 2026 10:00:00 +0300" }), ...Array.from({ length: 25 }, (_, index) => letter(index + 2))];
    const { digest, reads } = setup(all, letters => reply(letters.map(item => verdict(item.uid, { useful: false }))));
    expect(await digest.run()).toEqual({ read: 25, kept: 0 });
    expect(reads).not.toContain(1);
    all.pop();
    expect(await digest.run()).toEqual({ read: 0, kept: 0 });
    all.push(letter(3, { subject: "Новое в пересозданной папке" }));
    expect(await digest.run()).toEqual({ read: 1, kept: 0 });
  });

  it("numbers links instead of passing them to the model", () => {
    expect(markLinks("a https://x.y/1. b (https://x.y/2) https://x.y/1")).toEqual({ text: "a [L1] b ([L2] [L1]", links: ["https://x.y/1", "https://x.y/2"] });
  });

  it("repeats a dropped read, but not a refusal", async () => {
    let calls = 0;
    const dropped = '{"error": {"message": "[SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred"}}';
    expect(await retryRead(async () => { if (++calls < 3) throw new Error(dropped); return "ok"; }, [1, 1])).toBe("ok");
    await expect(retryRead(async () => { throw new Error(dropped); }, [1])).rejects.toThrow(/^\[SSL/);
    calls = 0;
    await expect(retryRead(async () => { calls++; throw new Error("Client permission denied: mail:read"); }, [1, 1])).rejects.toThrow(/permission/);
    expect(calls).toBe(1);
  });

  it("refuses an answer that is not the agreed JSON", () => {
    expect(() => parseVerdicts("всё хорошо", [letter(1)])).toThrow(/JSON/);
    expect(() => parseVerdicts('{"letters":{}}', [letter(1)])).toThrow(/letters/);
  });
});
