import { lstat, open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { workspaceAllowed } from "./agents";
import { validBytes } from "./handoff-files";
import { changeText, resultFiles } from "./proof-plan";
import { AgentOpsError } from "./tasks";
import type { AgentTask } from "./types";

type Query = { scope?: string; from?: string; until?: string; q?: string };

export function commandTasks(visible: AgentTask[], query: Query) {
  if (query.scope === "search") {
    // The whole visible queue, not the window the page happens to hold; archived tasks are found too and say so.
    const words = (query.q ?? "").slice(0, 200).toLowerCase().replaceAll("ё", "е").split(/\s+/).filter(Boolean);
    if (!words.length) throw new AgentOpsError("BAD_REQUEST", "Нужны слова для поиска.", {}, 400);
    const hits = visible.flatMap(task => {
      const title = task.title.toLowerCase().replaceAll("ё", "е"), all = [task.id, title, task.spec.goal.toLowerCase().replaceAll("ё", "е")].join(" ");
      return words.every(word => all.includes(word)) ? [{ task, near: words.every(word => title.includes(word)) || task.id === words[0] }] : [];
    }).sort((a, b) => Number(b.near) - Number(a.near) || b.task.updatedAt.localeCompare(a.task.updatedAt));
    return { ok: true, total: hits.length, tasks: hits.slice(0, 12).map(({ task }) => ({ id: task.id, title: task.title, at: task.updatedAt, state: task.state, changes: [], totalFiles: 0, ...(task.archivedAt ? { archived: true } : {}) })) };
  }
  const from = Date.parse(query.from ?? ""), until = Date.parse(query.until ?? "");
  const changes = query.scope === "claude";
  if ((!changes && query.scope !== "yesterday") || !(until > from && until - from <= 26 * 3600000)) {
    throw new AgentOpsError("BAD_PERIOD", "Нужен один календарный день и известная команда.", {}, 400);
  }
  const inside = (at: string) => Date.parse(at) >= from && Date.parse(at) < until;
  const selected = visible.flatMap(task => {
    if (task.archivedAt) return [];
    const files = new Set<string>();
    let at = "";
    if (changes) {
      for (const attempt of task.attempts) {
        const when = attempt.endedAt ?? attempt.startedAt;
        if (!/^claude(?:[-_]code)?$/i.test(attempt.executor) || !inside(when) || !attempt.changedFiles?.length) continue;
        if (when > at) at = when;
        for (const name of attempt.changedFiles) files.add(name);
      }
      if (!files.size) return [];
    } else {
      if (!inside(task.updatedAt) || ["verified", "cancelled"].includes(task.state)) return [];
      at = task.updatedAt;
    }
    return [{ id: task.id, title: task.title, at, state: task.state, changes: [...files].slice(0, 8), totalFiles: files.size }];
  }).sort((a, b) => b.at.localeCompare(a.at));
  return { ok: true, total: selected.length, tasks: selected.slice(0, 30) };
}

const mimeTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
  mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg",
};

// A browser selects an index, never a file path. Recheck the recorded path even for a verified task.
export async function mediaResult(task: AgentTask, index: unknown, roots: string[]) {
  const missing = () => new AgentOpsError("PREVIEW_MISSING", "Предпросмотр этого результата недоступен.", {}, 404);
  const dir = task.workdir;
  if (task.state !== "verified" || !dir || !isAbsolute(dir) || !workspaceAllowed(dir, roots) ||
      typeof index !== "string" || !/^(0|[1-9]\d{0,5})$/.test(index)) throw missing();
  const name = task.result?.changedFiles?.[Number(index)];
  if (!name || isAbsolute(name) || /[:\x00-\x1f]/.test(name) || name.split(/[\\/]/).some(part => !part || part.startsWith("."))) throw missing();
  const ext = extname(name).slice(1).toLowerCase(), path = resolve(dir, name);
  if (!Object.prototype.hasOwnProperty.call(mimeTypes, ext) || !workspaceAllowed(path, [dir])) throw missing();
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || relative(path, await realpath(path))) throw missing();
    if (info.size > 16 * 1024 * 1024) throw new AgentOpsError("MEDIA_LIMIT", "Для просмотра доступны файлы до 16 МиБ.", {}, 413);
    const handle = await open(path, "r");
    try {
      const checked = await handle.stat();
      if (checked.ino !== info.ino || checked.dev !== info.dev || checked.size !== info.size || checked.nlink !== 1) throw missing();
      const bytes = Buffer.alloc(info.size);
      if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length || !validBytes(ext, bytes)) throw missing();
      return { ok: true, mime: mimeTypes[ext], data: bytes.toString("base64") };
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof AgentOpsError) throw error;
    throw missing();
  }
}

const PRIVATE_FILE = /(^|\/)(\.env[^/]*|[^/]*(secret|token|credential|password|private[-_.]?key)[^/]*|[^/]*\.(pem|key|pfx))$/i;
const MAX_FILES = 60, MAX_CHARS = 24_000;
/** What an attempt changed, file by file, for the owner's eyes. Private files are named, never shown. */
export async function resultChanges(task: AgentTask) {
  if (!task.workdir || !await stat(task.workdir).then(info => info.isDirectory(), () => false)) return { files: [], total: 0, note: "Рабочей папки этого поручения больше нет." };
  const found = await resultFiles(task), { base, git: repo } = found, root = await realpath(task.workdir);
  // Older records name the files only in the result. Every name is checked: it was written by an executor.
  const files = found.files.length ? found.files : [...new Set(task.result?.changedFiles ?? [])].map(path => path.replaceAll("\\", "/"));
  const inside = async (path: string) => {
    if (isAbsolute(path) || /[:\x00-\x1f]/.test(path) || path.split("/").some(part => !part || part === "..")) return false;
    const real = await realpath(resolve(root, path)).catch(() => undefined);
    return !real || workspaceAllowed(real, [root]);
  };
  const shown = await Promise.all(files.slice(0, MAX_FILES).map(async path => {
    if (!await inside(path)) return { path, hidden: "Файл вне рабочей папки не показываю." };
    if (PRIVATE_FILE.test(path)) return { path, hidden: "Файл с секретами не показываю." };
    if (/\.(png|jpe?g|gif|webp|bmp|ico|mp4|webm|mov|mp3|wav|ogg|zip|7z|gz|exe|dll|bin|pdf|glb|blend|psd|safetensors|onnx|docx|xlsx|pptx)$/i.test(path)) return { path, hidden: "Не текстовый файл." };
    const text = await changeText(task.workdir!, path, repo ? base : undefined).catch(() => undefined);
    return text === undefined ? { path, hidden: "Файла нет: его удалили или переместили." } : { path, text: text.slice(0, MAX_CHARS), truncated: text.length > MAX_CHARS };
  }));
  return { files: shown, total: files.length };
}

/** Reading formats only: nothing that runs, no pages, no office files with macros. */
const OPENABLE = /\.(pdf|docx|xlsx|pptx|odt|ods|rtf|txt|md|csv|png|jpe?g|webp|gif|mp4|webm|mp3|wav|ogg)$/i;
/** The browser names a position in the accepted result, never a path; the path is rechecked the same way as a preview. */
export async function resultDocument(task: AgentTask, index: unknown, roots: string[]): Promise<string> {
  const missing = () => new AgentOpsError("NOT_FOUND", "Этого файла больше нет в рабочей папке поручения.", {}, 404);
  const name = task.state === "verified" && Number.isInteger(index) ? task.result?.changedFiles?.[index as number]?.replaceAll("\\", "/") : undefined;
  if (!name || isAbsolute(name) || /[:\x00-\x1f]/.test(name) || name.split("/").some(part => !part || part.startsWith("."))) throw missing();
  if (!OPENABLE.test(name) || PRIVATE_FILE.test(name)) throw new AgentOpsError("NOT_OPENABLE", "Такие файлы Мастерская сама не открывает. Открой папку и реши сам.", {}, 415);
  const folder = await resultFolder(task, roots), path = await realpath(resolve(folder, name)).catch(() => undefined);
  if (!path || !workspaceAllowed(path, [folder]) || !(await stat(path)).isFile() || !OPENABLE.test(path)) throw missing();
  return path;
}

/** The folder comes from the task's own record, never from the request. */
export async function resultFolder(task: AgentTask, roots: string[]): Promise<string> {
  const folder = task.workdir ? await realpath(task.workdir).catch(() => undefined) : undefined;
  if (!folder || !(await stat(folder)).isDirectory()) throw new AgentOpsError("NOT_FOUND", "Рабочей папки этого поручения больше нет.", {}, 404);
  const allowed = await Promise.all([...roots, ...(task.worktree ? [task.worktree.path] : [])].map(root => realpath(root).catch(() => root)));
  if (!workspaceAllowed(folder, allowed)) throw new AgentOpsError("FORBIDDEN", "Папка находится вне разрешённых рабочих каталогов.", {}, 403);
  return folder;
}
