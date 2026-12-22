import { createRequire } from "node:module";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../server-paths";
import { bridgeStateDir } from "../services/snarkbridge-policy";
import { expandPath } from "../services/workshop-components";
import type { ProjectedItem, ProjectionSource, ProjectionState, SavedAnswer } from "./registry";
import type { AgentTask } from "./types";

/**
 * Work kept in the files and databases of installed programs, read without starting them. Everything is opened for
 * reading only; the programs stay the owners of their queues. A program that is not installed or has not worked yet
 * gives an empty list, a damaged store gives an error and keeps the previous rows (WorkRegistry does that).
 */
type Row = Record<string, unknown>;
type Item = Omit<ProjectedItem, "system" | "source">;
export type SourceOptions = { folder?: string; now?: () => number };
const DAY = 86_400_000;

type Database = { prepare(sql: string): { all(...values: unknown[]): Row[] }; close(): void };
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string | URL, options: { readOnly: boolean }) => Database };
const exists = (path: string) => stat(path).then(() => true, () => false);

/** Tables that are not there yet are an empty list: the program creates them on its first run. */
async function rows(path: string, queries: Record<string, string>): Promise<Record<string, Row[]> | undefined> {
  if (!await exists(path)) return undefined;
  // Even a read-only connection leaves service files beside a closed database. With no live journal the file is opened
  // as immutable and nothing appears in the program's folder; a running program already has its journal there.
  const live = await stat(path + "-wal").then(info => info.size > 0, () => false), quiet = pathToFileURL(path);
  quiet.search = "?immutable=1";
  const db = new DatabaseSync(live ? path : quiet, { readOnly: true });
  try {
    const tables = new Set(db.prepare("select name from sqlite_master where type='table'").all().map(row => String(row.name)));
    return Object.fromEntries(Object.entries(queries).map(([table, sql]) => [table, tables.has(table) ? db.prepare(sql).all() : []]));
  } finally { db.close(); }
}

type Manifest = { variables: Record<string, { default?: string }>; components: Array<{ id: string; path: string }> };
let manifest: Promise<Manifest> | undefined;
/** The same map of folders the backup and the versions panel use. */
async function componentFolder(id: string): Promise<string> {
  const map = await (manifest ??= readFile(join(repoRoot, "deploy/snarkdeploy/manifest.json"), "utf8").then(text => JSON.parse(text) as Manifest).catch(error => { manifest = undefined; throw error; }));
  const component = map.components.find(item => item.id === id);
  if (!component) throw new Error(`Компонента ${id} нет в карте программ.`);
  return expandPath(component.path, map.variables);
}

const text = (value: unknown, limit = 200) => typeof value === "string" && value.trim() ? value.replace(/\s+/g, " ").trim().slice(0, limit) : undefined;
/** ISO text, seconds or milliseconds since 1970; anything else counts as the epoch, never as «now». */
export function stamp(...values: unknown[]): string {
  for (const value of values) {
    const number = typeof value === "number" ? value : typeof value === "string" && /^\d+(\.\d+)?$/.test(value) ? Number(value) : undefined;
    const at = number !== undefined ? number * (number < 1e11 ? 1000 : 1) : typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isFinite(at) && at > 0) return new Date(at).toISOString();
  }
  return new Date(0).toISOString();
}
/** Finished work fades after a while; open work stays however old it is. */
const recent = (items: Item[], now: number, days = 7) => items.filter(item => !["done", "failed"].includes(item.state) || now - Date.parse(item.updatedAt) < days * DAY);

const JOB_STATES: Record<string, ProjectionState> = {
  queued: "waiting", pending: "waiting", waiting: "waiting", scheduled: "waiting", created: "waiting", submitted: "waiting", paused: "waiting",
  running: "active", processing: "active", in_progress: "active", started: "active", generating: "active",
  blocked: "stalled", unknown: "stalled", interrupted: "stalled",
  done: "done", succeeded: "done", success: "done", completed: "done", complete: "done",
  failed: "failed", error: "failed", cancelled: "failed", canceled: "failed", rejected: "failed",
};
/** A word this table does not know is shown as waiting together with the word itself, so nothing is called finished by guess. */
export const jobState = (status: unknown): ProjectionState => JOB_STATES[String(status ?? "").toLowerCase()] ?? "waiting";
const JOB_WORDS: Record<string, string> = { queued: "в очереди", pending: "в очереди", waiting: "ждёт", running: "выполняется", processing: "выполняется", blocked: "остановлено", unknown: "исход неизвестен",
  done: "готово", succeeded: "готово", completed: "готово", failed: "ошибка", error: "ошибка", cancelled: "отменено", interrupted: "прервано" };
const jobWord = (status: unknown) => JOB_WORDS[String(status ?? "").toLowerCase()] ?? text(status, 40);

type Read = (folder: string, now: number) => Promise<Item[]>;
const source = (system: string, label: string, component: string, read: Read) => (options: SourceOptions = {}): ProjectionSource => ({
  system, label, fetch: async () => { const folder = options.folder ?? await componentFolder(component); return await exists(folder) ? read(folder, options.now?.() ?? Date.now()) : []; },
});

/** Only the address of a published page: editor and sign-in addresses carry private parameters. */
const page = (value: unknown): { url?: string } => { try { const url = new URL(String(value)); return url.protocol === "https:" ? { url: url.origin + url.pathname } : {}; } catch { return {}; } };
const PUBLICATION: Record<string, [ProjectionState, string]> = {
  published: ["done", "опубликовано"], failed: ["failed", "ошибка"], "needs review": ["stalled", "нужна проверка"], "auth required": ["stalled", "нужен вход на площадку"],
  "draft saved": ["waiting", "сохранён черновик"], prepared: ["waiting", "подготовлено"], ready: ["waiting", "готово к публикации"],
};
export const publisherSource = source("publisher", "Project Publisher", "project-publisher", async (folder, now) => {
  const found = await rows(join(folder, "data", "publisher.sqlite3"), { publications: "select project_slug, platform, status, url, updated_at, published_at from publications", projects: "select slug, title from projects" });
  const names = new Map((found?.projects ?? []).map(row => [row.slug, text(row.title)]));
  return recent((found?.publications ?? []).map(row => {
    const [state, progress] = PUBLICATION[String(row.status).toLowerCase()] ?? ["waiting", text(row.status, 40)];
    return { externalId: `${row.project_slug}:${row.platform}`, title: `${names.get(row.project_slug) ?? row.project_slug} → ${row.platform}`, state, progress, updatedAt: stamp(row.updated_at, row.published_at), ...(state === "done" ? page(row.url) : {}) };
  }), now);
});

const DANCE: Record<string, string> = { evaluate: "Оценка модели", train: "Обучение", generate: "Генерация движения", preprocess: "Подготовка данных", ingest: "Загрузка данных" };
export const danceSource = source("dance2music", "Dance2Music", "dance2music", async (folder, now) => {
  const found = await rows(join(folder, "data", "d2m.sqlite"), { jobs: "select id, kind, status, progress, message, params, created_at, started_at, finished_at from jobs" });
  return recent((found?.jobs ?? []).map(row => {
    let label: string | undefined; try { label = text(JSON.parse(String(row.params)).label); } catch { /* old rows have no label */ }
    const share = Number(row.progress);
    return { externalId: String(row.id), title: label ?? DANCE[String(row.kind)] ?? String(row.kind), state: jobState(row.status), progress: [jobWord(row.status), jobState(row.status) === "active" && share > 0 ? `${Math.round(share <= 1 ? share * 100 : share)}%` : ""].filter(Boolean).join(" · "), detail: text(row.message, 300), updatedAt: stamp(row.finished_at, row.started_at, row.created_at) };
  }), now);
});

export const yueSource = source("yue2", "YuE2 Studio", "yue2-studio", async (folder, now) => {
  const found = await rows(join(folder, "data", "library.sqlite"), { music_jobs: "select id, title, style, status, message, submitted_at from music_jobs" });
  return recent((found?.music_jobs ?? []).map(row => ({ externalId: String(row.id), title: text(row.title) ?? "Музыка без названия", state: jobState(row.status), progress: jobWord(row.status), detail: text(row.message, 300) ?? text(row.style, 200), updatedAt: stamp(row.submitted_at) })), now);
});

export const mixarSource = source("mixar", "Mixar", "mixar-local-backend", async (folder, now) => {
  const file = join(folder, "generation_jobs_state.json");
  if (!await exists(file)) return [];
  const data = JSON.parse(await readFile(file, "utf8")) as { jobs?: Row[] };
  if (!Array.isArray(data.jobs)) throw new Error("Нет корректного списка генераций Mixar.");
  // The payload carries whole pictures: only names, states and dates leave this function.
  return recent(data.jobs.map(job => ({ externalId: String(job.id), title: [job.service, job.model].map(value => text(value, 80)).filter(Boolean).join(" · ") || String(job.id), state: job.cancelled === true ? "failed" as const : jobState(job.state), progress: job.cancelled === true ? "отменено" : jobWord(job.state), detail: text(job.user_message, 300), updatedAt: stamp(job.updated_at, job.created_at) })), now);
});

const CALLS: Record<string, [ProjectionState, string]> = {
  new: ["waiting", "новый"], draft: ["active", "черновик заявки"], ready: ["waiting", "заявка готова"], submitted: ["waiting", "подано, ждёт ответа"], accepted: ["done", "принято"], rejected: ["failed", "отказ"],
};
export const rabbitSource = source("white-rabbit", "Белый Кролик", "white-rabbit", async (folder, now) => {
  const file = join(folder, "registry.json");
  if (!await exists(file)) return [];
  const data = JSON.parse(await readFile(file, "utf8")) as { items?: Row[] | Record<string, Row> } | Row[];
  const list = Array.isArray(data) ? data : Array.isArray(data.items) ? data.items : Object.values(data.items ?? {});
  return recent(list.filter(call => call.status !== "skipped").map(call => {
    const advice = call.advice as { state?: string; options?: Array<{ title?: unknown }> } | undefined, asks = call.status === "draft" && advice?.state === "asks";
    const [state, progress] = asks ? ["needs_owner" as const, "какую работу подаём?"] : CALLS[String(call.status ?? "new")] ?? ["waiting", text(call.status, 40)];
    const names = asks ? (advice?.options ?? []).map(option => text(option?.title, 60)).filter(Boolean).map(name => `«${name}»`).join(", ") : "";
    const detail = [asks ? `Какую работу подаём?${names ? ` Варианты: ${names}.` : ""}` : "", call.deadline ? `Срок ${call.deadline}` : ""].filter(Boolean).join(" ") || undefined;
    return { externalId: String(call.id), title: text(call.title) ?? String(call.id), state, progress, detail, updatedAt: stamp(call.updated_at, call.selected_at), url: "/white-rabbit", ...(typeof call.folder === "string" ? { folder: call.folder } : {}) };
  }), now);
});

export const editorialSource = source("editorial", "Редакция", "editorial", async (folder, now) => {
  const lines = await readFile(join(folder, "telegram_out_sent.jsonl"), "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
  return recent(lines.split("\n").filter(Boolean).slice(-200).flatMap(line => {
    try { const row = JSON.parse(line) as Row; return [{ externalId: `${row.chat_id ?? row.channel}:${row.message_id}`, title: text(row.what) ?? "Публикация", state: "done" as const, progress: `отправлено: ${row.where ?? row.channel}`, updatedAt: stamp(row.timestamp) }]; }
    catch { return []; }
  }), now);
});

const STAGES: Array<[RegExp, ProjectionState, string]> = [[/^00/, "waiting", "входящий"], [/^10/, "waiting", "разобран"], [/^20/, "active", "редактура"], [/^30/, "waiting", "готов"], [/^40/, "waiting", "подан, ждёт ответа"]];
export const textsSource = source("texts", "Публикация текстов", "text-publishing", async folder => {
  const conveyor = join(folder, "Конвейер"), items: Item[] = [];
  for (const stage of await readdir(conveyor, { withFileTypes: true }).catch(() => [])) {
    // «Личное» and «Архив» are not work, and are not named here.
    const known = stage.isDirectory() ? STAGES.find(([name]) => name.test(stage.name)) : undefined;
    if (known) for (const entry of await readdir(join(conveyor, stage.name), { withFileTypes: true })) if (entry.isDirectory()) {
      const path = join(conveyor, stage.name, entry.name);
      items.push({ externalId: entry.name, title: entry.name, state: known[1], progress: known[2], updatedAt: (await stat(path)).mtime.toISOString(), folder: path });
    }
  }
  return items;
});

/** Factory's own jobs, one row each; lines and obstacles come from its API (registry.ts) and are not repeated. */
export const factoryJobsSource = source("factory-jobs", "Фабрика · задания", "factory", async (folder, now) => {
  const found = await rows(join(folder, "data", "factory.sqlite3"), {
    jobs: "select id, line_id, kind, state, error, updated_at, created_at from jobs where state in ('queued','pending','running','blocked','waiting') or updated_at > datetime('now','-9 days')",
    commands: "select key, command, source, status, summary, error, created_at, finished_at from commands where status in ('waiting','running','unknown') or created_at > datetime('now','-9 days')",
  });
  return recent([
    ...(found?.jobs ?? []).map((row): Item => ({ externalId: `job:${row.id}`, title: `${row.line_id ?? "Фабрика"}: ${row.kind}`, state: jobState(row.state), progress: jobWord(row.state), detail: text(row.error, 300), updatedAt: stamp(row.updated_at, row.created_at) })),
    ...(found?.commands ?? []).map((row): Item => ({ externalId: `command:${row.key}`, title: `Команда «${row.command}»${row.source ? ` от ${row.source}` : ""}`, state: jobState(row.status), progress: jobWord(row.status), detail: text(row.summary, 300) ?? text(row.error, 300), updatedAt: stamp(row.finished_at, row.created_at) })),
  ], now);
});

/** Values of these columns are JSON text: "null" is an absent target, not a word. */
const unpacked = (row: Row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value === "null" ? null : value]));
export const toveSaved = (options: SourceOptions = {}): SavedAnswer => async field => {
  if (field === "lines") return undefined;
  const found = await rows(join(options.folder ?? await componentFolder("tove"), "data", "tove.sqlite3"), field === "goals" ? { goals: "select id, title, objective, status, target, last_value, verified_units, stalled, updated_at from goals" } : { obstacles: "select id, title, kind, detail, status, created_at from obstacles where status = 'open'" });
  return found && { [field]: found[field]!.map(unpacked) };
};
export const factorySaved = (options: SourceOptions = {}): SavedAnswer => async field => {
  if (field === "goals") return undefined;
  const found = await rows(join(options.folder ?? await componentFolder("factory"), "data", "factory.sqlite3"), field === "lines" ? { lines: "select id, title as name, status from lines" } : { obstacles: "select * from obstacles where status = 'open'" });
  return found && { [field]: found[field]!.map(unpacked) };
};

/** Receipts of what other clients asked through the bridge. The ones handed to the Workshop name their task. */
export function bridgeSource(options: SourceOptions = {}): ProjectionSource {
  return { system: "snarkbridge", label: "SnarkBridge", fetch: async () => {
    const folder = join(options.folder ?? bridgeStateDir(), "orchestration"), now = options.now?.() ?? Date.now(), items: Item[] = [];
    for (const name of await readdir(folder).catch(() => [] as string[])) {
      if (!/^agent_[0-9a-f]+\.json$/.test(name)) continue;
      let row: Row; try { row = JSON.parse(await readFile(join(folder, name), "utf8")) as Row; } catch { continue; /* being written right now */ }
      const taskId = text(row.snarkroute_task_id, 40);
      items.push({ externalId: String(row.id), title: `${text(row.owner, 40) ?? "Клиент"} → ${text(row.executor, 60) ?? text(row.route, 60) ?? "исполнитель"}`, state: jobState(row.status), progress: jobWord(row.status), detail: text(row.error, 300), updatedAt: stamp(row.updated_at, row.created_at), ...(taskId ? { taskId } : {}) });
    }
    return recent(items, now);
  } };
}

/** Researches of the Tech Radar: the ones in work and the week's results. */
export function radarSource(apiUrl = "http://127.0.0.1:4317", now = () => Date.now()): ProjectionSource {
  return { system: "tech-radar", label: "Технорадар", fetch: async () => {
    const response = await fetch(`${apiUrl}/api/tech-radar`, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`Технорадар: HTTP ${response.status}`);
    const data = await response.json() as { projects?: Row[]; jobs?: Row[] };
    if (!Array.isArray(data.jobs)) throw new Error("Нет корректного списка исследований.");
    const names = new Map((data.projects ?? []).map(project => [project.id, text(project.name)]));
    return recent(data.jobs.map(job => ({ externalId: String(job.id), title: `Исследование: ${names.get(job.projectId) ?? job.projectId}`, state: jobState(job.status), progress: jobWord(job.status), detail: text(job.error, 300), updatedAt: stamp(job.updatedAt, job.createdAt), url: "#research" })), now());
  } };
}

const HEAD_BYTES = 262_144;
async function head(path: string): Promise<Row[]> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEAD_BYTES), { bytesRead } = await file.read(buffer, 0, HEAD_BYTES, 0);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    return lines.slice(0, 12).flatMap(line => { try { return [JSON.parse(line) as Row]; } catch { return []; } });
  } finally { await file.close(); }
}
/**
 * Codex and Claude Code sessions of the last three days, whoever started them. Only the program, the folder and the
 * time are read; what was said in a session never leaves its file. The dispatcher's own sessions are recognised by
 * their id and joined to their task (linkWork).
 */
export function sessionsSource(options: { claude?: string; codex?: string; now?: () => number } = {}): ProjectionSource {
  return { system: "sessions", label: "Сеансы Codex и Claude", fetch: async () => {
    const now = options.now?.() ?? Date.now(), items: Item[] = [];
    const add = async (tool: string, path: string, describe: (rows: Row[]) => { id?: unknown; cwd?: unknown; program: boolean }) => {
      const info = await stat(path).catch(() => undefined);
      if (!info || now - info.mtimeMs > 3 * DAY) return;
      const { id, cwd, program } = describe(await head(path));
      if (typeof id !== "string") return;
      items.push({ externalId: id, title: `${tool} · ${typeof cwd === "string" && cwd ? basename(cwd.replaceAll("\\", "/")) : "папка неизвестна"}`, state: now - info.mtimeMs < 10 * 60_000 ? "active" : "done", progress: program ? "запущен программой" : "открыт вручную", updatedAt: info.mtime.toISOString() });
    };
    const claude = options.claude ?? join(homedir(), ".claude", "projects"), codex = options.codex ?? join(homedir(), ".codex", "sessions");
    for (const folder of await readdir(claude, { withFileTypes: true }).catch(() => [])) if (folder.isDirectory())
      for (const name of await readdir(join(claude, folder.name)).catch(() => [] as string[])) if (name.endsWith(".jsonl"))
        await add("Claude Code", join(claude, folder.name, name), rows => { const row = rows.find(item => item.cwd); return { id: name.slice(0, -6), cwd: row?.cwd, program: String(row?.entrypoint ?? "").startsWith("sdk") }; });
    for (let back = 0; back < 4; back += 1) {
      const day = new Date(now - back * DAY), folder = join(codex, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
      for (const name of await readdir(folder).catch(() => [] as string[])) if (name.endsWith(".jsonl"))
        await add("Codex", join(folder, name), rows => { const meta = (rows[0]?.payload ?? rows[0] ?? {}) as Row; return { id: meta.id, cwd: meta.cwd, program: meta.source === "exec" || /exec|sdk/i.test(String(meta.originator ?? "")) }; });
    }
    return items;
  } };
}

export const localSources = (apiUrl: string): ProjectionSource[] => [
  factoryJobsSource(), publisherSource(), danceSource(), yueSource(), mixarSource(), rabbitSource(), editorialSource(), textsSource(), bridgeSource(), radarSource(apiUrl), sessionsSource(),
];

const folderKey = (path: string | undefined) => path?.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
/**
 * Joins a row of another system with the task doing the same work: the task named by the system, the task whose
 * attempt is this very session, the newest task working in the row's folder. A title alone never joins anything.
 */
export function linkWork<T extends ProjectedItem>(items: T[], tasks: AgentTask[]): Array<T & { task?: { id: string; title: string; state: string } }> {
  const byId = new Map(tasks.map(task => [task.id, task])), bySession = new Map<string, AgentTask>();
  for (const task of tasks) for (const attempt of task.attempts) if (attempt.sessionId) bySession.set(attempt.sessionId, task);
  const newest = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return items.map(item => {
    const folder = folderKey(item.folder);
    const task = (item.taskId ? byId.get(item.taskId) : undefined) ?? (item.system === "sessions" ? bySession.get(item.externalId) : undefined)
      ?? (folder ? newest.find(candidate => { const place = folderKey(candidate.spec.workspace ?? candidate.workdir); return place === folder || place?.startsWith(folder + "/"); }) : undefined);
    return task ? { ...item, taskId: task.id, task: { id: task.id, title: task.title, state: task.state } } : item;
  });
}
