import { lstat, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { ProjectCard, ProjectCardChange } from "../libraries/project-view";
import { privateFile } from "../libraries/project-sources";
import type { AgentOpsStore } from "./store";
import { AgentOpsError } from "./tasks";

/**
 * What the owner himself says about a project of the library. The library stays the list of projects and the owner of
 * their folders; this is one small file of remarks keyed by the project id. Files and folders are only named here:
 * nothing is copied, moved or indexed.
 */
export const PROJECT_STATUSES = ["idea", "active", "paused", "done", "archive"] as const;
export const PROJECT_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
const STATE = "project-cards", LOG = 100;
type Cards = Record<string, ProjectCard>;
const bad = (message: string): never => { throw new AgentOpsError("BAD_CARD", message, {}, 400); };

export async function projectCards(store: AgentOpsStore): Promise<Cards> {
  const saved = await store.readState<Cards>(STATE, {});
  return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
}

async function place(value: unknown, kind: "folder" | "file"): Promise<string> {
  // Network and device paths are not opened on somebody's word: a share may ask for a password or hang.
  if (typeof value !== "string" || !isAbsolute(value) || /^[\\/]{2}/.test(value) || value.length > 1000 || /[\x00-\x1f*?"<>|]/.test(value)) return bad("Нужен полный путь на этом компьютере.");
  const path = resolve(value), info = await lstat(path).catch(() => undefined), real = info && await realpath(path).catch(() => undefined);
  if (!info || !real) return bad(`Не найдено: ${path}`);
  if (relative(path, real) || info.isSymbolicLink()) return bad(`Это ссылка, укажи настоящее место: ${path}`);
  if (kind === "folder" ? !(await stat(path)).isDirectory() : !info.isFile()) return bad(kind === "folder" ? `Это не папка: ${path}` : `Это не файл: ${path}`);
  if (path.split(/[\\/]/).slice(1).some(part => privateFile(part)) || privateFile(basename(path))) return bad("Скрытые файлы и файлы с ключами к проекту не привязываю.");
  return path;
}

/** Only the named fields change; an empty value clears a field. */
export async function cardPatch(input: unknown): Promise<Partial<ProjectCard>> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return bad("Нужны поля карточки.");
  const raw = input as Record<string, unknown>, patch: Partial<ProjectCard> = {};
  for (const key of Object.keys(raw)) if (!["description", "status", "priority", "deadline", "folders", "apps", "files"].includes(key)) bad(`Неизвестное поле: ${key.slice(0, 40)}`);
  const list = async (key: "folders" | "files" | "apps", max: number, check: (value: unknown) => string | Promise<string>) => {
    if (!(key in raw)) return;
    const values = raw[key];
    if (!Array.isArray(values) || values.length > max) return bad(`${key}: не больше ${max}.`);
    const rows: string[] = [];
    for (const value of values) { const row = await check(value); if (!rows.some(old => old.toLowerCase() === row.toLowerCase())) rows.push(row); }
    patch[key] = rows;
  };
  if ("description" in raw) { if (typeof raw.description !== "string" || raw.description.length > 4000) bad("Описание: до 4000 символов."); patch.description = (raw.description as string).trim() || undefined; }
  if ("status" in raw) { if (raw.status && !PROJECT_STATUSES.includes(raw.status as never)) bad("Неизвестный статус."); patch.status = raw.status as ProjectCard["status"] || undefined; }
  if ("priority" in raw) { if (raw.priority && !PROJECT_PRIORITIES.includes(raw.priority as never)) bad("Неизвестный приоритет."); patch.priority = raw.priority as ProjectCard["priority"] || undefined; }
  if ("deadline" in raw) {
    const date = raw.deadline;
    if (date && (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date) || new Date(date + "T00:00:00Z").toISOString().slice(0, 10) !== date)) bad("Срок: дата вида 2027-01-31.");
    patch.deadline = date as string || undefined;
  }
  await list("folders", 10, value => place(value, "folder"));
  await list("files", 60, value => place(value, "file"));
  await list("apps", 20, value => typeof value === "string" && /^[\w-]{1,60}$/.test(value) ? value : bad("Неизвестное приложение."));
  return patch;
}

const words = (value: unknown) => value === undefined ? undefined : Array.isArray(value) ? value.join(", ").slice(0, 300) || undefined : String(value).slice(0, 300);
export async function saveProjectCard(store: AgentOpsStore, projectId: string, patch: Partial<ProjectCard>, at = new Date().toISOString()): Promise<ProjectCard> {
  let saved!: ProjectCard;
  await store.updateState<Cards>(STATE, {}, cards => {
    const old = cards[projectId] ?? { log: [] }, changes: ProjectCardChange[] = [];
    const next: ProjectCard = { ...old, ...patch };
    for (const key of Object.keys(patch) as Array<Exclude<keyof ProjectCard, "log" | "updatedAt">>) {
      const from = words(old[key]), to = words(next[key]);
      if (from !== to) changes.push({ at, field: key, ...(from ? { from } : {}), ...(to ? { to } : {}) });
      if (next[key] === undefined) delete next[key];
    }
    if (changes.length) { next.log = [...old.log ?? [], ...changes].slice(-LOG); next.updatedAt = at; }
    saved = next;
    return changes.length ? { ...cards, [projectId]: next } : cards;
  });
  return saved;
}
