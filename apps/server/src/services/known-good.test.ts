import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { notProven, readKnownGood, recordKnownGood } from "./known-good";
import type { SentinelRunResult } from "./sentinel";

const source = (letter = "a") => ({ revision: letter.repeat(40), sourceHash: "b".repeat(64), dirty: false });
const run = (diagnostics: object = {}): SentinelRunResult => ({ checkedAt: "", status: "ok", tickets: [], tiles: [], pulse: {} as never,
  diagnostics: { disk: { state: "ok" }, backup: { state: "ok" }, server: { state: "ok" }, packages: { state: "ok" }, frontend: { state: "ok", build: "c".repeat(64) }, queue: { state: "ok" }, ...diagnostics } });
const minutes = (count: number) => new Date(Date.parse("2026-12-22T10:00:00Z") + count * 60_000);

describe("last proven working version", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "known-good-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("is recorded only for committed code that ran long enough and matches its builds", async () => {
    expect(notProven(undefined, run(), 1e9)).toContain("без сведений");
    expect(notProven({ ...source(), dirty: true }, run(), 1e9)).toContain("незакоммиченными");
    expect(notProven(source(), run({ server: { state: "warning" } }), 1e9)).toContain("Исходники");
    expect(notProven(source(), run({ packages: { state: "unknown" } }), 1e9)).toContain("пакетов");
    expect(notProven(source(), run({ frontend: { state: "ok" } }), 1e9)).toContain("интерфейса");
    expect(notProven(source(), run({ queue: { state: "unknown" } }), 1e9)).toContain("Очередь");
    expect((await recordKnownGood(dir, run(), source(), minutes(0), minutes(9))).reason).toContain("меньше 10 минут");
    expect(await readKnownGood(dir)).toEqual([]);
    expect((await recordKnownGood(dir, run(), source(), minutes(0), minutes(10))).versions[0]).toMatchObject({ revision: "a".repeat(40), verifiedAt: minutes(10).toISOString() });
  });

  it("keeps the previous proven version while a newer one is still unproven, and refuses a damaged record", async () => {
    await recordKnownGood(dir, run(), source("a"), minutes(0), minutes(20));
    const waiting = await recordKnownGood(dir, run(), source("d"), minutes(30), minutes(32));
    expect(waiting).toMatchObject({ reason: expect.any(String), versions: [{ revision: "a".repeat(40) }] });
    const both = await recordKnownGood(dir, run(), source("d"), minutes(30), minutes(45));
    expect(both.versions.map(item => item.revision[0])).toEqual(["d", "a"]);
    const seen = await recordKnownGood(dir, run(), source("d"), minutes(30), minutes(50));
    expect(seen.versions[0]).toMatchObject({ verifiedAt: minutes(45).toISOString(), lastSeenAt: minutes(50).toISOString() });
    expect(JSON.parse(await readFile(join(dir, "known-good.json"), "utf8")).versions).toHaveLength(2);
    await writeFile(join(dir, "known-good.json"), "{}");
    await expect(recordKnownGood(dir, run(), source("d"), minutes(30), minutes(55))).rejects.toThrow("damaged");
    expect(await readFile(join(dir, "known-good.json"), "utf8")).toBe("{}");
  });
});
