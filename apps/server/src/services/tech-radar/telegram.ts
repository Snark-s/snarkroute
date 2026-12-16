/**
 * Tech Radar sources from the owner's Telegram channels (D-28). Only Telegram's own public web pages are read:
 * - kind "channel": posts of a public channel, https://t.me/s/<handle>;
 * - kind "comments": the public discussion threads under a channel's posts (Telegram's comments widget), i.e. the
 *   part of a linked chat that Telegram shows without signing in (owner: comments are enough, 09.12.2026).
 * No cookies, no account, fixed origin, no redirects. Message text is untrusted data for White Rabbit to read.
 */
import { isNetworkError, normalizeGithubUrl } from "./github";
import { readTelegramGroup } from "./telegram-group";

export type TelegramKind = "channel" | "comments" | "group";
export type TelegramSource = {
  id: string; kind: TelegramKind; handle: string; title?: string; enabled: boolean; addedAt: string; intervalMinutes: number;
  /** Highest post id seen (channel) and highest comment id seen per post (comments). */
  cursor: { post?: number; comments?: Record<string, number> };
  lastCheckedAt?: string; lastOkAt?: string; lastError?: string;
  lastPoll?: {postsSeen:number;threadsSeen:number;commentsSeen:number;newMessages:number;newLinks:number};
  /** A thread got more new comments than one public page shows (100): some were missed, next check comes sooner. */
  overflow?: { at: string; posts: number[] };
  stats: { messages: number; links: number; github: number; other: number };
  /** Last links that are not GitHub repositories (kept for the owner to see; never opened). */
  recentOther: Array<{ url: string; at: string; post: string }>;
};
export type TelegramMessage = { key: string; post: number; comment?: number; date: string | null; text: string; links: string[] };

const ORIGIN = "https://t.me";
const HANDLE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const FIRST_RUN_DAYS = 3;
/** The most comments the public widget shows for one thread. */
export const THREAD_PAGE = 100;

export function parseTelegramSource(input: string, kind?: TelegramKind): { kind: TelegramKind; handle: string } {
  const text = String(input ?? "").trim();
  const privateGroup = /^(?:https?:\/\/)?(?:www\.)?t\.me\/c\/([1-9][0-9]{0,14})(?:\/[1-9][0-9]*)?\/?(?:\?.*)?$/i.exec(text) ?? /^c\/([1-9][0-9]{0,14})$/.exec(text);
  if (privateGroup && (!kind || kind === "group")) return {kind:"group",handle:"c/"+privateGroup[1]};
  const match = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/(?:s\/)?([A-Za-z][A-Za-z0-9_]{3,31})\/?(?:\?.*)?$/i.exec(text) ?? /^@?([A-Za-z][A-Za-z0-9_]{3,31})$/.exec(text);
  if (!match || !HANDLE.test(match[1])) throw new Error("Нужна ссылка на публичный канал вида https://t.me/<имя> или @имя.");
  return { kind: kind === "comments" || kind === "group" ? kind : "channel", handle: match[1] };
}

const unescape = (value: string) => value.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16))).replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");

/** Plain text of a message block: line breaks kept, tags dropped, at most 1500 characters. */
function blockText(html: string): string {
  return unescape(html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, 1500);
}

/** External links of one message block: href attributes, without Telegram's own navigation links. */
function blockLinks(block: string): string[] {
  const links = new Set<string>();
  for (const [, raw] of block.matchAll(/href="(https?:\/\/[^"]+)"/gi)) {
    const url = unescape(raw);
    let parsed: URL;
    try { parsed = new URL(url); } catch { continue; }
    if (/^(?:www\.)?(?:t\.me|telegram\.me|telegram\.org)$/i.test(parsed.hostname)) continue;
    try { links.add(normalizeGithubUrl(url).canonicalUrl); }
    catch { links.add(parsed.toString()); }
  }
  return [...links].slice(0, 20);
}

const textBlock = (part: string) => /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(part)?.[1] ?? "";

/** Posts of https://t.me/s/<handle>: id, date, text and external links. */
export function parseChannelPage(html: string, handle: string): { title?: string; messages: TelegramMessage[] } {
  const title = /<meta property="og:title" content="([^"]*)"/.exec(html)?.[1];
  const parts = html.split(/(?=<div class="tgme_widget_message_wrap)/);
  const messages: TelegramMessage[] = [];
  for (const part of parts) {
    const post = new RegExp(`data-post="${handle}/(\\d+)"`, "i").exec(part);
    if (!post) continue;
    const id = Number(post[1]);
    messages.push({ key: `${handle}/${id}`, post: id, date: /<time[^>]*datetime="([^"]+)"/.exec(part)?.[1] ?? null, text: blockText(textBlock(part)), links: blockLinks(part) });
  }
  return { title: title ? unescape(title) : undefined, messages };
}

/** Comments of the public discussion widget of one post; `more` = older comments exist beyond this page. */
export function parseDiscussionPage(html: string, handle: string, post: number): TelegramMessage[] & { more?: boolean } {
  const parts = html.split(/(?=<div class="tgme_widget_message )/);
  const messages = new Map<number, TelegramMessage>();
  for (const part of parts) {
    // The message's own id; links inside a quoted reply point to other comments and are ignored.
    const comment = /^<div class="tgme_widget_message [^>]*data-post-id="(\d+)"/.exec(part);
    if (!comment) continue;
    const id = Number(comment[1]);
    const text = textBlock(part);
    messages.set(id, { key: `${handle}/${post}?comment=${id}`, post, comment: id, date: /<time[^>]*datetime="([^"]+)"/.exec(part)?.[1] ?? null, text: blockText(text), links: blockLinks(text) });
  }
  return Object.assign([...messages.values()], { more: /js-messages_more[^>]*data-before="\d+"/.test(html) });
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
 * a source never floods the batch with its whole history. Returns the advanced cursor and threads that overflowed.
 */
export async function readTelegramSource(source: TelegramSource, fetcher: Fetcher = fetch, now = Date.now()): Promise<{ title?: string; messages: TelegramMessage[]; cursor: TelegramSource["cursor"]; overflow: number[]; diagnostics: NonNullable<TelegramSource["lastPoll"]> }> {
  if(source.kind==="group")return readTelegramGroup(source);
  const since = now - FIRST_RUN_DAYS * 86_400_000;
  const fresh = (message: TelegramMessage) => !message.date || Date.parse(message.date) >= since;
  const channel = parseChannelPage(await page(fetcher, `/s/${source.handle}`), source.handle);
  const lastPost = Math.max(0, ...channel.messages.map(message => message.post));
  if(!channel.messages.length && source.cursor.post)throw new Error("Telegram: no posts parsed despite an existing cursor; cannot confirm an empty feed.");
  const diagnostics = {postsSeen:channel.messages.length,threadsSeen:0,commentsSeen:0,newMessages:0,newLinks:0};
  const counts=(messages:TelegramMessage[])=>({...diagnostics,newMessages:messages.length,newLinks:messages.reduce((sum,m)=>sum+m.links.length,0)});
  if (source.kind === "channel") {
    const known = source.cursor.post;
    const messages = channel.messages.filter(message => known === undefined ? fresh(message) : message.post > known);
    return { title: channel.title, messages, cursor: { ...source.cursor, post: Math.max(known ?? 0, lastPost) }, overflow: [], diagnostics: counts(messages) };
  }
  // Comments: threads keep growing under older posts, so every post on the channel page is re-read each time.
  const comments = { ...(source.cursor.comments ?? {}) };
  const messages: TelegramMessage[] = [], overflow: number[] = [];
  for (const post of channel.messages.map(message => message.post).sort((a, b) => b - a)) {
    const html = await page(fetcher, `/${source.handle}/${post}?embed=1&discussion=1&comments_limit=${THREAD_PAGE}`);
    const known = comments[String(post)];
    const thread = parseDiscussionPage(html, source.handle, post);
    diagnostics.threadsSeen++; diagnostics.commentsSeen+=thread.length;
    messages.push(...thread.filter(message => known === undefined ? fresh(message) : (message.comment ?? 0) > known));
    const oldest = Math.min(...thread.map(message => message.comment ?? Infinity));
    if (known !== undefined && thread.more && oldest > known) overflow.push(post);
    const top = Math.max(known ?? 0, ...thread.map(message => message.comment ?? 0));
    if (top) comments[String(post)] = top;
  }
  return { title: channel.title, messages, cursor: { ...source.cursor, post: lastPost || source.cursor.post, comments }, overflow, diagnostics: counts(messages) };
}

export const isGithubRepositoryLink = (url: string) => { try { normalizeGithubUrl(url); return true; } catch { return false; } };
