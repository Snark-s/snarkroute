import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

/**
 * Executors are looked at every minute, and each look used to start `claude --version`, `codex --version`,
 * `opencode --version` and `where codex` anew. A program's version changes only with its file, so the answer is kept
 * while the file is the same, half an hour at most; a bare name has no file to watch and is kept for ten minutes.
 * The sign-in is never kept: it can change at any moment. A failed start is never kept either.
 */
const known = new Map<string, { at: number; stamp: string; value: unknown }>();
const stampOf = async (command: string) => isAbsolute(command) ? stat(command).then(info => `${info.mtimeMs}/${info.size}`, () => undefined) : "";

export async function rememberedProgramAnswer<T>(key: string, command: string, read: () => Promise<T | undefined>, now: () => number = Date.now): Promise<T | undefined> {
  const stamp = await stampOf(command), old = known.get(key);
  if (old && stamp !== undefined && old.stamp === stamp && now() - old.at < (stamp ? 30 : 10) * 60_000) return old.value as T;
  known.delete(key);
  const value = await read();
  if (value !== undefined && stamp !== undefined) known.set(key, { at: now(), stamp, value });
  return value;
}
export function forgetProgramAnswer(key: string): void { known.delete(key); }
