import { createRequire } from "node:module";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bridgeSource, danceSource, editorialSource, factoryJobsSource, factorySaved, jobState, linkWork, mixarSource, publisherSource, rabbitSource, radarSource, sessionsSource, stamp, textsSource, toveSaved, yueSource } from "./local-sources";
import { factorySource, toveSource, WorkRegistry, type ProjectedItem } from "./registry";
import { AgentOpsStore } from "./store";
import type { AgentTask } from "./types";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void } };
const NOW = Date.parse("2026-12-22T12:00:00Z"), now = () => NOW;

describe("work kept in the files of other programs", () => {
  let root: string;
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "local-sources-")); });
  afterAll(async () => { vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const put = async (path: string, text: string) => { const file = join(root, path); await mkdir(dirname(file), { recursive: true }); await writeFile(file, text); return file; };
  const db = async (path: string, sql: string) => { const file = join(root, path); await mkdir(dirname(file), { recursive: true }); const base = new DatabaseSync(file); base.exec(sql); base.close(); };
  const brief = (items: Array<{ externalId: string; state: string; progress?: string }>) => items.map(item => [item.externalId, item.state, item.progress]);

  it("shows publications per platform; private editor addresses stay out", async () => {
    await db("pub/data/publisher.sqlite3", `pragma journal_mode=wal; create table projects(slug, title); insert into projects values('s','Город');
      create table publications(project_slug, platform, status, url, updated_at, published_at);
      insert into publications values('s','behance','Auth required','https://auth.example/login?code=SECRET','2026-10-01T00:00:00Z',null),('s','site','Published','https://site.example/work?share=TOKEN','2026-12-20T00:00:00Z',null),('s','old','Published','https://site.example/old','2026-11-01T00:00:00Z',null),('s','new','Something new','','2026-12-21T00:00:00Z',null);`);
    const items = await publisherSource({ folder: join(root, "pub"), now }).fetch();
    expect(brief(items)).toEqual([["s:behance", "stalled", "нужен вход на площадку"], ["s:site", "done", "опубликовано"], ["s:new", "waiting", "Something new"]]);
    expect(items[0]!.title).toBe("Город → behance"); expect(items[1]!.url).toBe("https://site.example/work"); expect(JSON.stringify(items)).not.toMatch(/SECRET|TOKEN/);
    // Reading a closed program leaves no trace in its folder.
    expect((await readdir(join(root, "pub/data"))).sort()).toEqual(["publisher.sqlite3"]);
  });

  it("reads the queues of Dance2Music, YuE2 and Mixar, without their contents", async () => {
    await db("d2m/data/d2m.sqlite", `create table jobs(id, kind, status, progress, message, params, created_at, started_at, finished_at);
      insert into jobs values('a','train','running',0.42,'эпоха 3','{"label":"Обучение B"}',1796600000,1796600000,null),('b','evaluate','failed',0,'код 1','{}','1700000000','1700000000','1700000001');`);
    expect(brief(await danceSource({ folder: join(root, "d2m"), now }).fetch())).toEqual([["a", "active", "выполняется · 42%"]]);
    await db("yue/data/library.sqlite", "create table music_jobs(id, title, style, status, message, submitted_at); insert into music_jobs values('m','Песня','джаз','queued',null,'2026-12-22T10:00:00Z');");
    expect(brief(await yueSource({ folder: join(root, "yue"), now }).fetch())).toEqual([["m", "waiting", "в очереди"]]);
    await put("mixar/generation_jobs_state.json", JSON.stringify({ jobs: [{ id: "g", service: "model_3d", model: "m", state: "running", payload: { image_bytes_b64: "PICTURE" }, updated_at: NOW / 1000 }, { id: "h", service: "x", state: "running", cancelled: true, updated_at: NOW / 1000 }] }));
    const mixar = await mixarSource({ folder: join(root, "mixar"), now }).fetch();
    expect(brief(mixar)).toEqual([["g", "active", "выполняется"], ["h", "failed", "отменено"]]); expect(JSON.stringify(mixar)).not.toContain("PICTURE");
  });

  it("gives an empty list for a program that is absent or has not worked yet, and an error for a damaged store", async () => {
    for (const make of [publisherSource, danceSource, yueSource, mixarSource, rabbitSource, editorialSource, textsSource, factoryJobsSource]) expect(await make({ folder: join(root, "absent"), now }).fetch()).toEqual([]);
    await mkdir(join(root, "fresh/data"), { recursive: true });
    for (const make of [publisherSource, danceSource, yueSource, mixarSource, rabbitSource, editorialSource, textsSource, factoryJobsSource]) expect(await make({ folder: join(root, "fresh"), now }).fetch()).toEqual([]);
    await put("bad/generation_jobs_state.json", "{");
    let time = NOW;
    const registry = new WorkRegistry({ store: new AgentOpsStore(join(root, "queue")), sources: [mixarSource({ folder: join(root, "bad"), now })], now: () => time });
    expect((await registry.list()).sources.mixar).toMatchObject({ ok: false, error: expect.any(String) });
    await put("bad/generation_jobs_state.json", JSON.stringify({ jobs: [{ id: "g", state: "queued", updated_at: NOW / 1000 }] })); time += 60_000;
    expect((await registry.list()).sources.mixar).toMatchObject({ ok: true, count: 1 });
    await put("bad/generation_jobs_state.json", JSON.stringify({ jobs: "?" })); time += 60_000;
    const kept = await registry.list(); expect(kept.sources.mixar!.ok).toBe(false); expect(kept.items).toHaveLength(1);
  });

  it("lists open calls, texts by stage and sent posts; skipped calls and private folders are not named", async () => {
    const folder = join(root, "rabbit/Заявки/Маяк");
    await put("rabbit/registry.json", JSON.stringify({ items: [{ id: "c1", title: "Маяк", status: "draft", deadline: "2027-01-10", updated_at: "2026-12-01T00:00:00Z", folder }, { id: "c2", title: "Мимо", status: "skipped" }, { id: "c3", title: "Отказ", status: "rejected", updated_at: "2026-01-01T00:00:00Z" }] }));
    expect(await rabbitSource({ folder: join(root, "rabbit"), now }).fetch()).toMatchObject([{ externalId: "c1", state: "active", detail: "Срок 2027-01-10", folder }]);
    // The rabbit's question about the work is a decision of the owner; once answered it is work again.
    const advice = { state: "asks", options: [{ title: "Прилив" }, { title: "Гроза" }, {}] };
    await put("asks/registry.json", JSON.stringify({ items: { c1: { id: "c1", title: "Маяк", status: "draft", deadline: "2027-01-10", advice }, c2: { id: "c2", title: "Мыс", status: "draft", advice: { ...advice, state: "decided" } } } }));
    expect(await rabbitSource({ folder: join(root, "asks"), now }).fetch()).toMatchObject([{ state: "needs_owner", detail: "Какую работу подаём? Варианты: «Прилив», «Гроза». Срок 2027-01-10", url: "/white-rabbit" }, { state: "active" }]);
    for (const name of ["20 Редактура/Оса", "40 Подано/Точка", "Личное/Дневник", "Архив/Старое"]) await put(`texts/Конвейер/${name}/a.md`, "x");
    expect(brief(await textsSource({ folder: join(root, "texts") }).fetch()).sort()).toEqual([["Оса", "active", "редактура"], ["Точка", "waiting", "подан, ждёт ответа"]].sort());
    await put("editorial/telegram_out_sent.jsonl", JSON.stringify({ timestamp: "2026-12-21T00:00:00Z", chat_id: "@snark", where: "snark_ai", message_id: 5, what: "Пост" }) + "\n{broken\n");
    expect(brief(await editorialSource({ folder: join(root, "editorial"), now }).fetch())).toEqual([["@snark:5", "done", "отправлено: snark_ai"]]);
  });

  it("shows Factory's jobs and waiting commands, and its saved lines while the program is closed", async () => {
    await db("factory/data/factory.sqlite3", `create table jobs(id, line_id, kind, state, error, updated_at, created_at); create table commands(key, command, source, status, summary, error, created_at, finished_at);
      create table lines(id, title, status); create table obstacles(id, title, status, needs, line_id, detail, created_at);
      insert into jobs values('j1','stock','generate','blocked','Бюджет','2026-10-16T00:00:00Z','2026-10-16T00:00:00Z'),('j2','stock','qa','done',null,'2026-10-16T00:00:00Z','2026-10-16T00:00:00Z');
      insert into commands values('k1','probe','owner','waiting',null,'Вход','2026-10-22T00:00:00Z',null); insert into lines values('stock','Adobe Stock','active'); insert into obstacles values('o1','Нет входа','open','owner','stock','','2026-10-22T00:00:00Z');`);
    expect(brief(await factoryJobsSource({ folder: join(root, "factory"), now }).fetch())).toEqual([["job:j1", "stalled", "остановлено"], ["command:k1", "waiting", "ждёт"]]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
    const closed = new WorkRegistry({ store: new AgentOpsStore(join(root, "closed")), sources: [factorySource("http://f", factorySaved({ folder: join(root, "factory") })), toveSource("http://t", toveSaved({ folder: join(root, "absent") }))], now });
    const view = await closed.list(); vi.unstubAllGlobals();
    expect(brief(view.items.filter(item => item.system === "factory"))).toEqual([["obstacle:o1", "needs_owner", undefined], ["line:stock", "active", undefined]]);
    expect(view.sources.factory).toMatchObject({ ok: true, note: "программа закрыта, показано сохранённое в её базе" });
    expect(view.sources.tove).toMatchObject({ ok: false, error: expect.stringContaining("ECONNREFUSED") });
  });

  it("reads Tove's goals from its base: a stored «null» target is no target", async () => {
    await db("tove/data/tove.sqlite3", `create table goals(id, title, objective, status, target, last_value, verified_units, stalled, updated_at); create table obstacles(id, title, kind, detail, status, created_at);
      insert into goals values('g','Реестр','Читать','active','null',0,3,0,'2026-12-16T00:00:00Z'); insert into obstacles values('o','Старое','x','','resolved','2026-10-01T00:00:00Z');`);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const items = await toveSource("http://t", toveSaved({ folder: join(root, "tove") })).fetch(); vi.unstubAllGlobals();
    expect(brief(items)).toEqual([["g", "active", "подтверждено 3"]]);
  });

  it("reads bridge receipts, radar researches and sessions without what was said in them", async () => {
    const id = "agent_" + "a".repeat(32);
    await put(`bridge/orchestration/${id}.json`, JSON.stringify({ id, owner: "chatgpt", executor: "snarkroute-workshop", status: "pending", snarkroute_task_id: "t-1", updated_at: "2026-12-20T00:00:00Z", result: { text: "SECRET" } }));
    await put("bridge/orchestration/event_sequence.json", "{}"); await put(`bridge/orchestration/agent_${"b".repeat(32)}.json`, "{half");
    const receipts = await bridgeSource({ folder: join(root, "bridge"), now }).fetch();
    expect(receipts).toMatchObject([{ externalId: id, title: "chatgpt → snarkroute-workshop", state: "waiting", taskId: "t-1" }]); expect(JSON.stringify(receipts)).not.toContain("SECRET");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ projects: [{ id: "p", name: "Maestro" }], jobs: [{ id: "r1", projectId: "p", status: "queued", createdAt: "2026-12-19T00:00:00Z" }, { id: "r2", projectId: "p", status: "failed", updatedAt: "2026-10-19T00:00:00Z" }] })));
    expect(await radarSource("http://r", now).fetch()).toMatchObject([{ externalId: "r1", title: "Исследование: Maestro", state: "waiting" }]); vi.unstubAllGlobals();
    const claude = await put("claude/p/s-1.jsonl", '{"type":"queue"}\n' + JSON.stringify({ type: "user", cwd: "Y:\\Процесс\\Маяк", entrypoint: "cli", message: "PRIVATE WORDS" }) + "\n"), old = await put("claude/p/s-2.jsonl", "{}\n");
    const codex = await put("codex/2026/12/22/rollout.jsonl", JSON.stringify({ payload: { id: "c-1", cwd: "/x/лес", source: "exec" } }) + "\n");
    await utimes(claude, new Date(NOW - 60_000), new Date(NOW - 60_000)); await utimes(codex, new Date(NOW - 3_600_000), new Date(NOW - 3_600_000)); await utimes(old, new Date(NOW - 9 * 86_400_000), new Date(NOW - 9 * 86_400_000));
    const sessions = await sessionsSource({ claude: join(root, "claude"), codex: join(root, "codex"), now }).fetch();
    expect(sessions.map(item => [item.externalId, item.title, item.state, item.progress])).toEqual([["s-1", "Claude Code · Маяк", "active", "открыт вручную"], ["c-1", "Codex · лес", "done", "запущен программой"]]);
    expect(JSON.stringify(sessions)).not.toContain("PRIVATE");
  });

  it("joins a row with a task by its id, its session or its folder, never by a title", () => {
    const task = (id: string, extra: object) => ({ id, title: "Маяк", state: "paused", updatedAt: "2026-12-20", spec: {}, attempts: [], ...extra }) as unknown as AgentTask;
    const tasks = [task("t-1", {}), task("t-2", { attempts: [{ sessionId: "s-1" }] }), task("t-3", { spec: { workspace: "y:\\Заявки\\Маяк\\черновик" } }), task("t-4", { updatedAt: "2026-12-21", spec: { workspace: "Y:/Заявки/Маяк-2" } })];
    const item = (system: string, externalId: string, extra: object = {}) => ({ system, externalId, title: "Маяк", state: "active", updatedAt: "", source: "pull", ...extra }) as ProjectedItem;
    const linked = linkWork([item("snarkbridge", "a", { taskId: "t-1" }), item("sessions", "s-1"), item("white-rabbit", "c", { folder: "Y:/Заявки/Маяк/" }), item("mixar", "s-1"), item("snarkbridge", "gone", { taskId: "t-9" })], tasks);
    expect(linked.map(row => row.task?.id)).toEqual(["t-1", "t-2", "t-3", undefined, undefined]);
  });

  it("never calls an unknown word finished and never dates it today", () => {
    expect(["DONE", "canceled", "загадка", null].map(jobState)).toEqual(["done", "failed", "waiting", "waiting"]);
    expect([stamp(1796600000), stamp("1796600000.5"), stamp("null", "2026-01-01T00:00:00Z"), stamp(undefined)]).toEqual(["2026-12-06T23:33:20.000Z", "2026-12-06T23:33:20.500Z", "2026-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z"]);
  });
});
