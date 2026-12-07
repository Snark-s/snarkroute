import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BrowserJournal, type BrowserTask } from "./task-access";

describe("SnarkBrowser send admission", () => {
  it("persists the site counter across instances, covers accounts and refuses excess before reserve", async () => {
    const directory = await mkdtemp(join(tmpdir(), "snarkbrowser-rate-"));
    try {
      const reserve = vi.fn(async (_key: string) => ({ execute: true, effect: { state: "started" } }));
      const task = { reserve } as unknown as BrowserTask;
      const journal = new BrowserJournal(directory);
      await journal.limit("example.com", 1);
      expect((await journal.reserve(task, "first", "example.com", "account-one")).execute).toBe(true);
      const restarted = new BrowserJournal(directory);
      await expect(restarted.reserve(task, "different", "example.com", "account-two")).rejects.toMatchObject({ code: "rate_limit" });
      expect(reserve).toHaveBeenCalledTimes(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
