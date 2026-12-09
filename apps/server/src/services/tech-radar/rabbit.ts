/**
 * White Rabbit reads Tech Radar's batches (owner, 09.12.2026): one pass over new Telegram messages and the owner's own
 * links. Open calls go to his inbox (rabbit.py imports them); tools come back here with his verdict. The thinking is
 * done by `rabbit_triage.py` in White Rabbit's folder through the existing ChatGPT subscription; no paid fallback.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";

/** One message waiting for White Rabbit: a Telegram post or comment, or a link the owner entered himself. */
export type RabbitMessage = { key: string; url: string; source: string; date: string | null; text: string; links: string[]; addedAt: string };
export type RabbitTool = { url: string; name: string; verdict: "research" | "watch"; why: string; source_url: string };
export type RabbitResult = { ok: true; model: string; messages: number; opportunities: number; inbox: string | null; titles: string[]; tools: RabbitTool[]; notes: string };
export type RabbitTriage = (messages: RabbitMessage[]) => Promise<RabbitResult>;
/** Last run, visible on the tile and the page. */
export type RabbitState = { lastAt?: string; ok?: boolean; error?: string; model?: string; messages?: number; opportunities?: number; tools?: number; notes?: string; nextTryAt?: string };
export type RabbitFinding = RabbitTool & { at: string; researched: boolean };

export const RABBIT_BATCH = 80;
export const RABBIT_PENDING_LIMIT = 600;

const home = () => process.env.WHITE_RABBIT_HOME || "Y:\\Приложения\\Белый Кролик";

/** Runs White Rabbit's fixed triage script; stdin carries the batch, nothing else is passed in. */
export const runRabbitTriage: RabbitTriage = messages => new Promise((resolve, reject) => {
  const child = execFile("python", [join(home(), "rabbit_triage.py")], {
    cwd: home(), windowsHide: true, timeout: 320_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }
  }, (error, stdout) => {
    let parsed: { ok?: boolean; error?: string } | undefined;
    try { parsed = JSON.parse(String(stdout).trim().split("\n").at(-1) ?? ""); } catch { /* reported below */ }
    if (parsed?.ok) return resolve(parsed as RabbitResult);
    reject(new Error(`Белый Кролик: ${parsed?.error ?? (error instanceof Error ? error.message : "нет ответа")}`.slice(0, 500)));
  });
  child.stdin?.end(JSON.stringify({ messages: messages.map(({ url, source, date, text, links }) => ({ url, source, date, text, links })) }), "utf8");
});
