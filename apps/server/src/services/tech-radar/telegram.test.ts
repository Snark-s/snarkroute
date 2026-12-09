import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TechRadarService } from "./service";
import { isGithubRepositoryLink, parseChannelPage, parseDiscussionPage, parseTelegramSource } from "./telegram";

const post = (handle: string, id: number, date: string, body: string) =>
  `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="${handle}/${id}"><div class="tgme_widget_message_text">${body}</div><a class="tgme_widget_message_date" href="https://t.me/${handle}/${id}"><time datetime="${date}"></time></a></div></div>`;
const channelPage = (handle: string, posts: string[]) => `<html><head><meta property="og:title" content="Канал &amp; ИИ"></head><body>${posts.join("")}</body></html>`;
const comment = (handle: string, postId: number, id: number, date: string, body: string, quoted = "") =>
  `<div class="tgme_widget_message js-widget_message" data-post-id="${id}">${quoted}<div class="tgme_widget_message_text js-message_text">${body}</div><a class="tgme_widget_message_date" href="https://t.me/${handle}/${postId}?comment=${id}"><time datetime="${date}"></time></a></div>`;

describe("telegram parsing", () => {
  it("accepts channel links and handles, rejects others", () => {
    expect(parseTelegramSource("https://t.me/Aironically", "comments")).toEqual({ kind: "comments", handle: "Aironically" });
    expect(parseTelegramSource("t.me/s/cgevent")).toEqual({ kind: "channel", handle: "cgevent" });
    expect(parseTelegramSource("@cgevent")).toEqual({ kind: "channel", handle: "cgevent" });
    expect(() => parseTelegramSource("https://evil.example/cgevent")).toThrow();
    expect(() => parseTelegramSource("https://t.me/+invitehash")).toThrow();
  });

  it("takes external links from channel posts, not Telegram's own", () => {
    const html = channelPage("cg", [post("cg", 10, "2026-12-09T10:00:00+00:00", `<a href="https://github.com/a/b">repo</a> <a href="https://t.me/cg/9">old</a> <a href="https://x.com/y?a=1&amp;b=2">x</a>`)]);
    const parsed = parseChannelPage(html, "cg");
    expect(parsed.title).toBe("Канал & ИИ");
    expect(parsed.messages).toEqual([{ key: "cg/10", post: 10, date: "2026-12-09T10:00:00+00:00", links: ["https://github.com/a/b", "https://x.com/y?a=1&b=2"] }]);
  });

  it("reads comment ids from the message itself, ignoring quoted replies", () => {
    const quoted = `<a class="tgme_widget_message_reply" href="https://t.me/ch/5?comment=1"><a href="https://github.com/quoted/repo">q</a></a>`;
    const html = comment("ch", 5, 7, "2026-12-09T10:00:00+00:00", `see <a href="https://github.com/c/d">d</a>`, quoted);
    expect(parseDiscussionPage(html, "ch", 5)).toEqual([{ key: "ch/5?comment=7", post: 5, comment: 7, date: "2026-12-09T10:00:00+00:00", links: ["https://github.com/c/d"] }]);
  });

  it("recognises GitHub repository links only", () => {
    expect(isGithubRepositoryLink("https://github.com/a/b")).toBe(true);
    expect(isGithubRepositoryLink("https://github.com/a")).toBe(false);
    expect(isGithubRepositoryLink("https://huggingface.co/a/b")).toBe(false);
  });
});

describe("telegram sources in the service", () => {
  let dir: string;
  let service: TechRadarService;
  afterEach(async () => { await service?.close(); await rm(dir, { recursive: true, force: true }); });
  // Research jobs wait at the quota gate, so nothing is fetched from GitHub or analysed.
  const radar = (directory: string, now: Date, telegramFetch: typeof fetch) => new TechRadarService({
    directory, now: () => now, telegramFetch, inventory: async () => [], collect: vi.fn(async () => { throw new Error("not used"); }), analyse: vi.fn(),
    gate: async () => ({ wait: { reason: "тест", until: now.getTime() + 3_600_000 } })
  });

  const fakeFetch = (pages: Record<string, string>, seen: string[]) => (async (input: string | URL) => {
    const url = String(input); seen.push(url);
    const body = pages[url.replace("https://t.me", "")];
    return new Response(body ?? "", { status: body === undefined ? 404 : 200 });
  }) as typeof fetch;

  it("sends only new GitHub links to research, remembers other links, and does not repeat on the next poll", async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-tg-"));
    const now = new Date("2026-12-09T12:00:00Z");
    const pages: Record<string, string> = {
      "/s/cgnews": channelPage("cgnews", [
        post("cgnews", 1, "2026-11-01T10:00:00+00:00", `<a href="https://github.com/old/one">old</a>`),
        post("cgnews", 2, "2026-12-09T10:00:00+00:00", `<a href="https://github.com/new/two">new</a> <a href="https://hf.co/m">m</a>`)
      ])
    };
    const seen: string[] = [];
    service = radar(dir, now, fakeFetch(pages, seen));
    const source = await service.addTelegramSource("https://t.me/cgnews");
    expect(source).toMatchObject({ id: "tg_channel_cgnews", title: "Канал & ИИ", cursor: { post: 2 }, stats: { messages: 1, github: 1, other: 1 } });
    expect(source.lastError).toBeUndefined();
    expect(source.recentOther.map(item => item.url)).toEqual(["https://hf.co/m"]);
    const projects = (await service.catalog()).projects;
    expect(projects.map(project => project.canonicalUrl)).toEqual(["https://github.com/new/two"]);
    expect(projects[0].mentions?.[0]).toMatchObject({ source: "telegram:cgnews", note: "https://t.me/cgnews/2" });

    await service.pollTelegram("tg_channel_cgnews", true);
    expect((await service.catalog()).projects.length).toBe(1);
    const health = await service.health();
    expect(health.telegram[0]).toMatchObject({ handle: "cgnews", lastError: null, stats: { messages: 1 } });
  });

  it("reads the chat's comment threads and records a network failure without losing the cursor", async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-tg-"));
    const now = new Date("2026-12-09T12:00:00Z");
    const pages: Record<string, string> = {
      "/s/chatty": channelPage("chatty", [post("chatty", 5, "2026-12-01T10:00:00+00:00", "post")]),
      "/chatty/5?embed=1&discussion=1&comments_limit=100": comment("chatty", 5, 70, "2026-12-09T09:00:00+00:00", `<a href="https://github.com/chat/repo">r</a>`) + comment("chatty", 5, 60, "2026-11-01T09:00:00+00:00", `<a href="https://github.com/too/old">r</a>`)
    };
    const seen: string[] = [];
    let offline = false;
    const fetcher = (async (input: string | URL) => { if (offline) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); return fakeFetch(pages, seen)(input); }) as typeof fetch;
    service = radar(dir, now, fetcher);
    const source = await service.addTelegramSource("https://t.me/chatty", "comments");
    expect(source.cursor.comments).toEqual({ "5": 70 });
    expect((await service.catalog()).projects.map(project => project.canonicalUrl)).toEqual(["https://github.com/chat/repo"]);
    expect((await service.catalog()).projects[0].mentions?.[0].source).toBe("telegram:chatty:чат");

    offline = true;
    await service.pollTelegram(source.id, true);
    const after = (await service.telegramSources())[0];
    expect(after.lastError).toMatch(/Сеть: Telegram не ответил/);
    expect(after.cursor.comments).toEqual({ "5": 70 });
  }, 20_000);
});
