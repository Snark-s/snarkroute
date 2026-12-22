import { mkdtemp, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { forgetProgramAnswer, rememberedProgramAnswer } from "./cli-version-memory";

it("asks a program for its version once per file, and again when the file changes, disappears or time passes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cli-version-")), file = join(dir, "tool.exe");
  try {
    await writeFile(file, "1");
    let now = 1_000_000, answer: string | undefined = "1.0";
    const read = vi.fn(async () => answer), ask = () => rememberedProgramAnswer("tool", file, read, () => now);
    expect([await ask(), await ask()]).toEqual(["1.0", "1.0"]); expect(read).toHaveBeenCalledTimes(1);
    answer = "2.0"; await writeFile(file, "22"); await utimes(file, new Date(), new Date(Date.now() + 5000));
    expect(await ask()).toBe("2.0"); expect(read).toHaveBeenCalledTimes(2);
    now += 31 * 60_000; await ask(); expect(read).toHaveBeenCalledTimes(3);
    await unlink(file); answer = undefined;
    expect(await ask()).toBeUndefined(); expect(await ask()).toBeUndefined(); expect(read).toHaveBeenCalledTimes(5);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("keeps a bare name for ten minutes and never keeps a failed start", async () => {
  let now = 0, answer: string | undefined;
  const read = vi.fn(async () => answer), ask = () => rememberedProgramAnswer("bare", "claude", read, () => now);
  await ask(); answer = "2.1"; await ask(); await ask(); expect(read).toHaveBeenCalledTimes(2);
  now = 11 * 60_000; await ask(); expect(read).toHaveBeenCalledTimes(3);
  forgetProgramAnswer("bare"); await ask(); expect(read).toHaveBeenCalledTimes(4);
});
