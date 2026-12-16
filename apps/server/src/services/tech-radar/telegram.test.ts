import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

  it("recognizes private group message links without using the message id as a cursor",()=>{
    expect(parseTelegramSource("https://t.me/c/2210543990/91412")).toEqual({kind:"group",handle:"c/2210543990"});
    expect(()=>parseTelegramSource("https://t.me/c/2210543990/91412","channel")).toThrow();
  });
  it("takes external links from channel posts, not Telegram's own", () => {
    const html = channelPage("cg", [post("cg", 10, "2026-12-09T10:00:00+00:00", `<a href="https://github.com/a/b">repo</a> <a href="https://t.me/cg/9">old</a> <a href="https://x.com/y?a=1&amp;b=2">x</a>`)]);
    const parsed = parseChannelPage(html, "cg");
    expect(parsed.title).toBe("Канал & ИИ");
    expect(parseChannelPage(channelPage("cg", [post("cg", 11, "2026-12-09T10:00:00+00:00", "Вышла&#33; &#x1F600;")]), "cg").messages[0].text).toBe("Вышла! \u{1F600}");
    expect(parsed.messages).toEqual([{ key: "cg/10", post: 10, date: "2026-12-09T10:00:00+00:00", text: "repo old x", links: ["https://github.com/a/b", "https://x.com/y?a=1&b=2"] }]);
  });

  it("reads comment ids from the message itself, ignoring quoted replies", () => {
    const quoted = `<a class="tgme_widget_message_reply" href="https://t.me/ch/5?comment=1"><a href="https://github.com/quoted/repo">q</a></a>`;
    const html = comment("ch", 5, 7, "2026-12-09T10:00:00+00:00", `see <a href="https://github.com/c/d">d</a>`, quoted);
    expect([...parseDiscussionPage(html, "ch", 5)]).toEqual([{ key: "ch/5?comment=7", post: 5, comment: 7, date: "2026-12-09T10:00:00+00:00", text: "see d", links: ["https://github.com/c/d"] }]);
  });

  it("recognises GitHub repository links only", () => {
    expect(isGithubRepositoryLink("https://github.com/a/b")).toBe(true);
    expect(isGithubRepositoryLink("http://github.com/Deekey1/dk-neuro")).toBe(true);
    expect(isGithubRepositoryLink("http://github.com.evil/a/b")).toBe(false);
    expect(isGithubRepositoryLink("https://user@github.com/a/b")).toBe(false);
    expect(isGithubRepositoryLink("https://github.com/a")).toBe(false);
    expect(isGithubRepositoryLink("https://huggingface.co/a/b")).toBe(false);
  });
});

describe("telegram sources in the service", () => {
  let dir: string;
  let service: TechRadarService;
  afterEach(async () => { await service?.close(); await rm(dir, { recursive: true, force: true }); });
  type Triage = NonNullable<ConstructorParameters<typeof TechRadarService>[0]>["triage"];
  // Research jobs wait at the quota gate, so nothing is fetched from GitHub or analysed.
  const radar = (directory: string, now: Date, telegramFetch: typeof fetch, triage: Triage) => new TechRadarService({
    directory, now: () => now, telegramFetch, triage, inventory: async () => [], collect: vi.fn(async () => { throw new Error("not used"); }), analyse: vi.fn(),
    gate: async () => ({ wait: { reason: "тест", until: now.getTime() + 3_600_000 } })
  });
  // White Rabbit stand-in: picks every GitHub link for research and every other link to watch.
  const rabbit = (calls: string[][]) => vi.fn(async (messages: Array<{ url: string; links: string[] }>) => {
    calls.push(messages.map(message => message.url));
    const tools = messages.flatMap(message => message.links.map(url => ({ url, name: url, verdict: (url.includes("github.com") ? "research" : "watch") as "research" | "watch", why: "полезно", source_url: message.url })));
    return { ok: true as const, model: "mock", messages: messages.length, opportunities: 0, inbox: null, titles: [], tools, notes: "" };
  });

  const fakeFetch = (pages: Record<string, string>, seen: string[]) => (async (input: string | URL) => {
    const url = String(input); seen.push(url);
    const body = pages[url.replace("https://t.me", "")];
    return new Response(body ?? "", { status: body === undefined ? 404 : 200 });
  }) as typeof fetch;

  it("gives new messages to White Rabbit once; only his research picks go to research", async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-tg-"));
    const now = new Date("2026-12-09T12:00:00Z");
    const pages: Record<string, string> = {
      "/s/cgnews": channelPage("cgnews", [
        post("cgnews", 1, "2026-11-01T10:00:00+00:00", `<a href="https://github.com/old/one">old</a>`),
        post("cgnews", 2, "2026-12-09T10:00:00+00:00", `Новая модель&#33;<br>смотрите <a href="http://github.com/New/Two">new</a> <a href="https://github.com/new/two">same</a> <a href="https://hf.co/m">m</a>`)
      ])
    };
    const seen: string[] = [], calls: string[][] = [];
    service = radar(dir, now, fakeFetch(pages, seen), rabbit(calls));
    const source = await service.addTelegramSource("https://t.me/cgnews");
    expect(source).toMatchObject({ id: "tg_channel_cgnews", title: "Канал & ИИ", intervalMinutes: 360, cursor: { post: 2 }, stats: { messages: 1, github: 1, other: 1 } });
    expect(calls).toEqual([["https://t.me/cgnews/2"]]);
    const projects = (await service.catalog()).projects;
    expect(projects.map(project => project.canonicalUrl)).toEqual(["https://github.com/new/two"]);
    expect(projects[0].mentions?.[0]).toMatchObject({ source: "telegram:cgnews", note: "Белый Кролик: полезно · https://t.me/cgnews/2" });

    await service.pollTelegram("tg_channel_cgnews", true);
    expect(calls.length).toBe(1);
    const health = await service.health();
    expect(health.telegram[0]).toMatchObject({ handle: "cgnews", lastError: null, intervalMinutes: 360, stats: { messages: 1 }, lastPoll: {newMessages:0,newLinks:0} });
    expect(health.rabbit).toMatchObject({ pending: 0, ok: true, model: "mock", tools: 2 });
    expect(health.rabbit.findings.map(item => [item.url, item.verdict, item.researched])).toEqual([["https://hf.co/m", "watch", false], ["https://github.com/new/two", "research", true]]);
  });

  it("recovers old HTTP research decisions and untriaged links once without resetting cursors", async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-recover-"));
    const now = new Date("2026-12-11T12:00:00Z"), at = now.toISOString();
    const legacy = { schemaVersion: 1, projects: [], jobs: [], inventory: [], rabbitPending: [],
      rabbitFindings: [{ url: "http://github.com/Deekey1/dk-neuro", name: "DK NEURO", verdict: "research", why: "полезно", source_url: "https://t.me/cgevent/17735", at, researched: false }],
      telegram: [{ id: "tg_channel_cgevent", handle: "cgevent", kind: "channel", enabled: true, addedAt: at, intervalMinutes: 360, cursor: {post:17735}, stats: {messages:1, links:2, github:0, other:2}, recentOther: [{url:"http://github.com/Deekey1/dk-neuro",at,post:"https://t.me/cgevent/17735"},{url:"http://github.com/Other/Repo",at,post:"https://t.me/cgevent/17734"}] }] };
    await writeFile(join(dir,"catalog.json"),JSON.stringify(legacy));
    const calls: string[][] = [];
    service = radar(dir,now,fakeFetch({},[]),rabbit(calls));
    await service.recoverGithubLinks();
    await service.recoverGithubLinks();
    const recovered = await service.catalog();
    expect(recovered.projects.map(p => p.canonicalUrl)).toEqual(["https://github.com/deekey1/dk-neuro"]);
    expect(recovered.jobs).toHaveLength(1);
    expect(recovered.rabbitFindings?.[0]).toMatchObject({url:"https://github.com/deekey1/dk-neuro",researched:true});
    expect(recovered.rabbitPending).toHaveLength(1);
    expect(recovered.rabbitPending?.[0].links).toEqual(["https://github.com/other/repo"]);
    expect(recovered.telegram?.[0].cursor).toEqual({post:17735});
    expect(calls).toEqual([]);
    await service.runRabbit(true);
    expect((await service.catalog()).projects.map(p=>p.canonicalUrl).sort()).toEqual(["https://github.com/deekey1/dk-neuro","https://github.com/other/repo"]);
    await service.recoverGithubLinks();
    expect((await service.catalog()).jobs).toHaveLength(2);
  });

  it("keeps the batch when White Rabbit fails and asks again later", async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-tg-"));
    let now = new Date("2026-12-09T12:00:00Z");
    const pages = { "/s/cgnews": channelPage("cgnews", [post("cgnews", 3, "2026-12-09T10:00:00+00:00", `<a href="https://github.com/a/b">b</a>`)]) };
    const calls: string[][] = [];
    const working = rabbit(calls);
    let down = true;
    const triage = vi.fn(async (messages: Parameters<typeof working>[0]) => { if (down) throw new Error("Лимит ChatGPT исчерпан; платный API не используется"); return working(messages); });
    service = new TechRadarService({ directory: dir, now: () => now, telegramFetch: fakeFetch(pages, []), triage, inventory: async () => [], collect: vi.fn(), analyse: vi.fn(), gate: async () => ({ wait: { reason: "тест", until: Date.now() + 3_600_000 } }) });
    await service.addTelegramSource("https://t.me/cgnews");
    let health = await service.health();
    expect(health.rabbit).toMatchObject({ pending: 1, ok: false, error: expect.stringContaining("Лимит ChatGPT") });
    expect((await service.catalog()).projects).toEqual([]);
    await service.runRabbit();
    expect(triage).toHaveBeenCalledTimes(1);
    down = false; now = new Date(now.getTime() + 31 * 60_000);
    await service.runRabbit();
    health = await service.health();
    expect(health.rabbit).toMatchObject({ pending: 0, ok: true });
    expect((await service.catalog()).projects.map(project => project.canonicalUrl)).toEqual(["https://github.com/a/b"]);
  });

  it("owner's links: GitHub to research at once, other links to White Rabbit", async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-tg-"));
    const now = new Date("2026-12-09T12:00:00Z");
    const calls: string[][] = [];
    service = radar(dir, now, fakeFetch({}, []), rabbit(calls));
    const result = await service.ownerLinks("Глянь http://github.com/own/repo и https://example.org/tool.", "от владельца");
    expect(result.research.accepted.map(item => item.url)).toEqual(["https://github.com/own/repo"]);
    expect(result.rabbit).toEqual({ queued: 1, links: ["https://example.org/tool"] });
    await service.runRabbit(true);
    expect(calls).toEqual([["https://example.org/tool"]]);
    expect((await service.catalog()).projects[0].mentions?.[0]).toMatchObject({ source: "владелец", note: "от владельца" });
  });

  it("reads all comment threads, flags an overflowing thread and keeps the cursor on a network failure", async () => {
    dir = await mkdtemp(join(tmpdir(), "radar-tg-"));
    const now = new Date("2026-12-09T12:00:00Z");
    const thread = (body: string) => `<div class="tgme_widget_messages">${body}</div>`;
    const pages: Record<string, string> = {
      "/s/chatty": channelPage("chatty", [post("chatty", 5, "2026-12-01T10:00:00+00:00", "post")]),
      "/chatty/5?embed=1&discussion=1&comments_limit=100": thread(comment("chatty", 5, 70, "2026-12-09T09:00:00+00:00", `смотрите <a href="https://github.com/chat/repo">r</a>`) + comment("chatty", 5, 60, "2026-11-01T09:00:00+00:00", `<a href="https://github.com/too/old">r</a>`))
    };
    const seen: string[] = [], calls: string[][] = [];
    let offline = false;
    const fetcher = (async (input: string | URL) => { if (offline) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); return fakeFetch(pages, seen)(input); }) as typeof fetch;
    service = radar(dir, now, fetcher, rabbit(calls));
    const source = await service.addTelegramSource("https://t.me/chatty", "comments");
    expect(source.cursor.comments).toEqual({ "5": 70 });
    expect(calls).toEqual([["https://t.me/chatty/5?comment=70"]]);
    expect((await service.catalog()).projects[0].mentions?.[0].source).toBe("telegram:chatty:чат");

    // 100+ new comments: the page starts above the cursor and offers older ones -> overflow, rechecked within an hour.
    pages["/chatty/5?embed=1&discussion=1&comments_limit=100"] = thread(`<div class="tme_messages_more accent_bghover js-messages_more" data-before="200"></div>` + comment("chatty", 5, 200, "2026-12-09T11:00:00+00:00", "много"));
    await service.pollTelegram(source.id, true);
    expect((await service.telegramSources())[0].overflow).toMatchObject({ posts: [5] });

    offline = true;
    await service.pollTelegram(source.id, true);
    const after = (await service.telegramSources())[0];
    expect(after.lastError).toMatch(/Сеть: Telegram не ответил/);
    expect(after.cursor.comments).toEqual({ "5": 200 });
  }, 20_000);
});
