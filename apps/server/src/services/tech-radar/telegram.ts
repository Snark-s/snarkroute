/**
 * Tech Radar sources from the owner's Telegram channels (D-28). Only Telegram's own public web pages are read:
 * - kind "channel": posts of a public channel, https://t.me/s/<handle>;
 * - kind "comments": the public discussion threads under a channel's recent posts (Telegram's comments widget),
 *   i.e. the part of a linked chat that Telegram shows without signing in. Free-standing chat messages are NOT
 *   visible this way; reading the whole chat needs a member account (owner's decision).
 * No cookies, no account, fixed origin, no redirects. Message text is untrusted data: only links are taken from it.
 */
import { isNetworkError } from "./github";

export type TelegramKind = "channel" | "comments";
export type TelegramSource = {
  id: string; kind: TelegramKind; handle: string; title?: string; enabled: boolean; addedAt: string; intervalMinutes: number;
  /** Highest post id seen (channel) and highest comment id seen per post (comments). */
  cursor: { post?: number; comments?: Record<string, number> };
  lastCheckedAt?: string; lastOkAt?: string; lastError?: string;
  stats: { messages: number; links: number; github: number; other: number };
  /** Last links that are not GitHub repositories (kept for the owner to see; never opened). */
  recentOther: Array<{ url: string; at: string; post: string }>;
};
export type TelegramMessage = { key: string; post: number; comment?: number; date: string | null; links: string[] };

const ORIGIN = "https://t.me";
const HANDLE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const FIRST_RUN_DAYS = 3;

export function parseTelegramSource(input: string, kind?: TelegramKind): { kind: TelegramKind; handle: string } {
  const text = String(input ?? "").trim();
  const match = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/(?:s\/)?([A-Za-z][A-Za-z0-9_]{3,31})\/?(?:\?.*)?$/i.exec(text) ?? /^@?([A-Za-z][A-Za-z0-9_]{3,31})$/.exec(text);
  if (!match || !HANDLE.test(match[1])) throw new Error("Нужна ссылка на публичный канал вида https://t.me/<имя> или @имя.");
  return { kind: kind === "comments" ? "comments" : "channel", handle: match[1] };
}

const unescape = (value: string) => value.replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

/** External links of one message block: href attributes, without Telegram's own navigation links. */
function blockLinks(block: string): string[] {
  const links = new Set<string>();
  for (const [, raw] of block.matchAll(/href="(https?:\/\/[^"]+)"/gi)) {
    const url = unescape(raw);
    let parsed: URL;
    try { parsed = new URL(url); } catch { continue; }
    if (/^(?:www\.)?(?:t\.me|telegram\.me|telegram\.org)$/i.test(parsed.hostname)) continue;
    links.add(parsed.toString());
  }
  return [...links].slice(0, 20);
}

/** Posts of https://t.me/s/<handle>: id, date and external links. */
export function parseChannelPage(html: string, handle: string): { title?: string; messages: TelegramMessage[] } {
  const title = /<meta property="og:title" content="([^"]*)"/.exec(html)?.[1];
  const parts = html.split(/(?=<div class="tgme_widget_message_wrap)/);
  const messages: TelegramMessage[] = [];
  for (const part of parts) {
    const post = new RegExp(`data-post="${handle}/(\\d+)"`, "i").exec(part);
    if (!post) continue;
    const id = Number(post[1]);
    messages.push({ key: `${handle}/${id}`, post: id, date: /<time[^>]*datetime="([^"]+)"/.exec(part)?.[1] ?? null, links: blockLinks(part) });
  }
  return { title: title ? unescape(title) : undefined, messages };
}

/** Comments of the public discussion widget of one post: comment id, date and external links. */
export function parseDiscussionPage(html: string, handle: string, post: number): TelegramMessage[] {
  const parts = html.split(/(?=<div class="tgme_widget_message )/);
  const messages = new Map<number, TelegramMessage>();
  for (const part of parts) {
    // The message's own id; links inside a quoted reply point to other comments and are ignored.
    const comment = /^<div class="tgme_widget_message [^>]*data-post-id="(\d+)"/.exec(part);
    if (!comment) continue;
    const id = Number(comment[1]);
    const text = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(part)?.[1] ?? "";
    messages.set(id, { key: `${handle}/${post}?comment=${id}`, post, comment: id, date: /<time[^>]*datetime="([^"]+)"/.exec(part)?.[1] ?? null, links: blockLinks(text) });
  }
  return [...messages.values()];
}

type Fetcher = typeof fetch;
async function page(fetcher: Fetcher, path: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetcher(`${ORIGIN}${path}`, { headers: { "User-Agent": "Mozilla/5.0 (SnarkRoute-TechRadar)", Accept: "text/html" }, redirect: "error", signal: AbortSignal.timeout(20_000) });
      if (response.status === 429) throw new Error("Telegram ограничил частоту запросов (429).");
      if (!response.ok) throw new Error(`Telegram ответил ${response.status}.`);
      const text = await response.text();
      if (text.length > 3_000_000) throw new Error("Слишком большая страница Telegram.");
      return text;
    } catch (error) {
      lastError = error;
      if (!isNetworkError(error) || attempt === 2) break;
      await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
  throw new Error(`Сеть: Telegram не ответил (${lastError instanceof Error ? lastError.message : String(lastError)}).`.slice(0, 300));
}

/**
 * New messages of a source since its cursor. The first run takes only the last FIRST_RUN_DAYS days, so connecting
 * a source never floods research with its whole history. Returns the advanced cursor.
 */
export async function readTelegramSource(source: TelegramSource, fetcher: Fetcher = fetch, now = Date.now()): Promise<{ title?: string; messages: TelegramMessage[]; cursor: TelegramSource["cursor"] }> {
  const since = now - FIRST_RUN_DAYS * 86_400_000;
  const fresh = (message: TelegramMessage) => !message.date || Date.parse(message.date) >= since;
  const channel = parseChannelPage(await page(fetcher, `/s/${source.handle}`), source.handle);
  const lastPost = Math.max(0, ...channel.messages.map(message => message.post));
  if (source.kind === "channel") {
    const known = source.cursor.post;
    const messages = channel.messages.filter(message => known === undefined ? fresh(message) : message.post > known);
    return { title: channel.title, messages, cursor: { ...source.cursor, post: Math.max(known ?? 0, lastPost) } };
  }
  // Comments: threads keep growing under older posts, so the last 10 posts are re-read each time.
  const comments = { ...(source.cursor.comments ?? {}) };
  const messages: TelegramMessage[] = [];
  for (const post of channel.messages.map(message => message.post).sort((a, b) => b - a).slice(0, 10)) {
    const html = await page(fetcher, `/${source.handle}/${post}?embed=1&discussion=1&comments_limit=100`);
    const known = comments[String(post)];
    const thread = parseDiscussionPage(html, source.handle, post);
    messages.push(...thread.filter(message => known === undefined ? fresh(message) : (message.comment ?? 0) > known));
    const top = Math.max(known ?? 0, ...thread.map(message => message.comment ?? 0));
    if (top) comments[String(post)] = top;
  }
  return { title: channel.title, messages, cursor: { ...source.cursor, post: lastPost || source.cursor.post, comments } };
}

export const isGithubRepositoryLink = (url: string) => /^https:\/\/(?:www\.)?github\.com\/[A-Za-z0-9-]+\/[\w.-]+/i.test(url);
