import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AgentTask } from "./types";
import { runCheck } from "./workspace";

/**
 * Tools of the cloud API executor (design api-executors §2.5), all confined to the task's workspace: a path must
 * resolve (through realpath, so junctions and symlinks count) inside it; .git and *.env files are never touched.
 * There is no shell and no network: run_check runs only a command check of the task's own contract.
 */
export const WORKSPACE_TOOL_NAMES = ["list", "read", "search", "write", "replace", "run_check"] as const;
export type WorkspaceToolName = typeof WORKSPACE_TOOL_NAMES[number];

const MAX_READ_LINES = 400, MAX_SEARCH_HITS = 100, MAX_FILE_BYTES = 2_000_000, MAX_WALK = 5_000;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".next", ".turbo", "__pycache__", ".venv"]);
const secret = (path: string) => /(^|[\\/])\.env(\.[^\\/]*)?$/i.test(path);
const inGit = (rel: string) => rel.split(/[\\/]/).includes(".git");

export class WorkspaceToolError extends Error {}

/** Tools this task may use, from its permissions. */
export function workspaceToolsFor(task: AgentTask): WorkspaceToolName[] {
  const permissions = task.spec.permissions ?? {};
  const tools: WorkspaceToolName[] = ["list", "read", "search"];
  if (permissions.fileWrite !== false) tools.push("write", "replace");
  if (permissions.shell !== "none" && (task.spec.checks ?? []).some(check => check.type === "command")) tools.push("run_check");
  return tools;
}

export class WorkspaceTools {
  constructor(private readonly root: string, private readonly task: AgentTask, private readonly signal?: AbortSignal) {}

  /** Absolute path inside the workspace or an error; a missing file is checked through its nearest existing parent. */
  async resolve(path: unknown, options: { mustExist?: boolean } = {}): Promise<string> {
    if (typeof path !== "string") path = ".";
    const raw = String(path).trim() || ".";
    const root = await realpath(this.root);
    const target = resolve(root, raw);
    const lexical = relative(root, target);
    if (isAbsolute(lexical) || lexical === ".." || lexical.startsWith(`..${sep}`)) throw new WorkspaceToolError(`Путь вне рабочей папки: ${raw}`);
    let probe = target, suffix = "";
    for (;;) {
      try { probe = await realpath(probe); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || options.mustExist) throw new WorkspaceToolError(`Нет такого пути: ${raw}`);
        const parent = dirname(probe);
        if (parent === probe) throw new WorkspaceToolError(`Нет такого пути: ${raw}`);
        suffix = join(probe.slice(parent.length + 1), suffix); probe = parent;
      }
    }
    const actual = suffix ? join(probe, suffix) : probe;
    const rel = relative(root, actual);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new WorkspaceToolError(`Путь вне рабочей папки: ${raw}`);
    if (inGit(rel)) throw new WorkspaceToolError("Каталог .git закрыт для инструментов.");
    if (secret(rel)) throw new WorkspaceToolError("Файлы .env закрыты для инструментов.");
    return actual;
  }

  private rel(path: string): string { return relative(this.root, path).replaceAll("\\", "/") || "."; }

  async invoke(tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (!workspaceToolsFor(this.task).includes(tool as WorkspaceToolName)) throw new WorkspaceToolError(`Инструмент ${tool} не разрешён этой задаче. Доступны: ${workspaceToolsFor(this.task).join(", ")}.`);
    switch (tool as WorkspaceToolName) {
      case "list": {
        const dir = await this.resolve(args.path, { mustExist: true });
        const entries = await readdir(dir, { withFileTypes: true });
        return { path: this.rel(dir), entries: entries.filter(entry => !SKIP_DIRS.has(entry.name) && !secret(entry.name)).slice(0, 300).map(entry => entry.isDirectory() ? `${entry.name}/` : entry.name) };
      }
      case "read": {
        const file = await this.resolve(args.path, { mustExist: true });
        if ((await lstat(file)).size > MAX_FILE_BYTES) throw new WorkspaceToolError("Файл больше 2 МБ.");
        const lines = (await readFile(file, "utf8")).split(/\r?\n/);
        const offset = Math.max(0, Math.trunc(Number(args.offset ?? 0)) || 0), limit = Math.min(MAX_READ_LINES, Math.max(1, Math.trunc(Number(args.limit ?? MAX_READ_LINES)) || MAX_READ_LINES));
        return { path: this.rel(file), totalLines: lines.length, offset, text: lines.slice(offset, offset + limit).map((line, index) => `${offset + index + 1}: ${line}`).join("\n"), more: offset + limit < lines.length };
      }
      case "search": {
        if (typeof args.pattern !== "string" || !args.pattern) throw new WorkspaceToolError("search требует pattern.");
        let regex: RegExp;
        try { regex = new RegExp(args.pattern, "i"); } catch { throw new WorkspaceToolError("pattern — неверное регулярное выражение."); }
        const start = await this.resolve(args.path, { mustExist: true });
        const hits: string[] = []; let walked = 0;
        const walk = async (dir: string): Promise<void> => {
          for (const entry of await readdir(dir, { withFileTypes: true })) {
            if (hits.length >= MAX_SEARCH_HITS || walked++ > MAX_WALK || this.signal?.aborted) return;
            if (SKIP_DIRS.has(entry.name) || secret(entry.name) || entry.isSymbolicLink()) continue;
            const path = join(dir, entry.name);
            if (entry.isDirectory()) { await walk(path); continue; }
            if (!entry.isFile() || (await lstat(path)).size > MAX_FILE_BYTES) continue;
            const text = await readFile(path, "utf8").catch(() => "");
            if (text.includes("\u0000")) continue;
            text.split(/\r?\n/).forEach((line, index) => { if (hits.length < MAX_SEARCH_HITS && regex.test(line)) hits.push(`${this.rel(path)}:${index + 1}: ${line.slice(0, 300)}`); });
          }
        };
        if ((await lstat(start)).isDirectory()) await walk(start);
        else (await readFile(start, "utf8")).split(/\r?\n/).forEach((line, index) => { if (hits.length < MAX_SEARCH_HITS && regex.test(line)) hits.push(`${this.rel(start)}:${index + 1}: ${line.slice(0, 300)}`); });
        return { hits, truncated: hits.length >= MAX_SEARCH_HITS };
      }
      case "write": {
        if (typeof args.content !== "string") throw new WorkspaceToolError("write требует content (строка).");
        const file = await this.resolve(args.path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, args.content, "utf8");
        return { path: this.rel(file), bytes: Buffer.byteLength(args.content) };
      }
      case "replace": {
        if (typeof args.old !== "string" || !args.old || typeof args.new !== "string") throw new WorkspaceToolError("replace требует old (непустая строка) и new.");
        const file = await this.resolve(args.path, { mustExist: true });
        const text = await readFile(file, "utf8");
        const count = text.split(args.old).length - 1;
        if (count !== 1) throw new WorkspaceToolError(count === 0 ? "old не найден в файле: прочитай файл заново." : `old встречается ${count} раз: возьми фрагмент длиннее.`);
        await writeFile(file, text.replace(args.old, () => args.new as string), "utf8");
        return { path: this.rel(file), replaced: 1 };
      }
      case "run_check": {
        const commands = (this.task.spec.checks ?? []).map((check, index) => ({ check, index })).filter(item => item.check.type === "command");
        const chosen = commands.find(item => item.index === Number(args.index)) ?? (args.index === undefined ? commands[0] : undefined);
        if (!chosen) throw new WorkspaceToolError(`Нет проверки-команды с index ${String(args.index)}. Есть: ${commands.map(item => item.index).join(", ")}.`);
        const result = await runCheck(chosen.check, this.root, this.signal);
        return { index: chosen.index, ok: result.ok, detail: result.detail.slice(-3000), output: result.content?.slice(-6000) };
      }
    }
  }
}
