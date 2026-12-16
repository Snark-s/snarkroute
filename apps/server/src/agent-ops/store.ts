import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentTask, TaskEvent } from "./types";

const LOG_LIMIT_BYTES = 2 * 1024 * 1024;

/** Read backwards to a line boundary. Keep complete UTF-8 sequences even when a
 * large message spans blocks. Older history need not be loaded for a task card. */
async function eventTail(path: string, limit: number): Promise<string[]> {
  if (limit <= 0) return [];
  const file = await open(path, "r");
  try {
    let end = (await file.stat()).size;
    let hasText = false, rows = 0;
    const chunks: Buffer[] = [];
    while (end > 0) {
      const length = Math.min(end, 64 * 1024);
      end -= length;
      const chunk = Buffer.alloc(length);
      const { bytesRead } = await file.read(chunk, 0, length, end);
      if (bytesRead !== length) throw new Error("Short read of task events");
      let start = 0;
      for (let i = length - 1; i >= 0; i--) {
        if (chunk[i] === 10) {
          if (hasText && ++rows >= limit) { start = i + 1; break; }
          hasText = false;
        } else if (chunk[i] !== 13) hasText = true;
      }
      chunks.push(chunk.subarray(start));
      if (rows >= limit) break;
    }
    return Buffer.concat(chunks.reverse()).toString("utf8").split(/\r?\n/).filter(Boolean);
  } finally { await file.close(); }
}

/** JSON files under data/agent-ops: state documents, one file per task, append-only events and logs. */
export class AgentOpsStore {
  private writes = new Map<string, Promise<unknown>>();
  private updates = new Map<string, Promise<void>>();

  constructor(readonly directory: string) {}

  path(...parts: string[]): string { return join(this.directory, ...parts); }

  /** Resolves when every pending document write has reached the disk. */
  async flush(): Promise<void> {
    while (this.writes.size || this.updates.size) await Promise.allSettled([...this.writes.values(), ...this.updates.values()]);
  }

  async readState<T>(name: string, fallback: T): Promise<T> {
    try { return JSON.parse(await readFile(this.path(`${name}.json`), "utf8")) as T; }
    catch { return fallback; }
  }

  writeState(name: string, value: unknown): Promise<void> {
    return this.writeJson(this.path(`${name}.json`), value);
  }

  /** Serializes read/merge/write for shared state indexes, without a parallel store. */
  updateState<T>(name: string, fallback: T, update: (value: T) => T): Promise<void> {
    const previous = this.updates.get(name) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => this.writeState(name, update(await this.readState(name, fallback))));
    this.updates.set(name, next);
    void next.finally(() => { if (this.updates.get(name) === next) this.updates.delete(name); }).catch(() => undefined);
    return next;
  }

  saveTask(task: AgentTask): Promise<void> {
    return this.writeJson(this.path("tasks", task.id, "task.json"), task);
  }

  async loadTasks(onIssue?: (kind: "directory" | "invalid" | "unreadable") => void): Promise<AgentTask[]> {
    const root = this.path("tasks");
    const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") onIssue?.("directory");
      return [];
    });
    const tasks: AgentTask[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const task = JSON.parse(await readFile(join(root, entry.name, "task.json"), "utf8")) as AgentTask;
        // Never guess a missing identity or let a mismatched file shadow another task.
        if (task?.id !== entry.name || !task.spec || !task.chain || !Array.isArray(task.attempts)
          || typeof task.state !== "string" || typeof task.updatedAt !== "string") {
          onIssue?.("invalid");
          continue;
        }
        tasks.push(task);
      } catch (error) {
        // A partial directory must remain untouched. Never expose the JSON parser's input.
        onIssue?.(error instanceof SyntaxError ? "invalid" : "unreadable");
      }
    }
    return tasks;
  }

  taskDirectory(id: string): string { return this.path("tasks", id); }

  async appendEvent(id: string, event: TaskEvent): Promise<void> {
    await mkdir(this.taskDirectory(id), { recursive: true });
    await appendFile(join(this.taskDirectory(id), "events.jsonl"), `${JSON.stringify(event)}\n`, "utf8");
  }

  async readEventHistory(id: string, limit = 200): Promise<{ events: TaskEvent[]; eventIssues?: { invalid?: number; unreadable?: boolean } }> {
    const events: TaskEvent[] = [];
    let lines: string[];
    try {
      lines = await eventTail(join(this.taskDirectory(id), "events.jsonl"), limit);
    } catch {
      return { events, eventIssues: { unreadable: true } };
    }
    let invalid = 0;
    for (const line of lines) {
      try {
        const event = JSON.parse(line) as TaskEvent;
        if (typeof event?.type !== "string" || typeof event.message !== "string"
          || typeof event.at !== "string" || !Number.isFinite(Date.parse(event.at))) {
          invalid++;
          continue;
        }
        events.push(event);
      } catch { invalid++; } // A partial write must not hide earlier receipts or expose broken text.
    }
    return invalid ? { events, eventIssues: { invalid } } : { events };
  }

  async readEvents(id: string, limit = 200): Promise<TaskEvent[]> {
    return (await this.readEventHistory(id, limit)).events;
  }

  /** Executor output, capped so a chatty run cannot fill the disk. */
  async appendLog(id: string, text: string): Promise<void> {
    const file = join(this.taskDirectory(id), "executor.log");
    await mkdir(this.taskDirectory(id), { recursive: true });
    const size = await stat(file).then(info => info.size).catch(() => 0);
    if (size >= LOG_LIMIT_BYTES) return;
    const chunk = size + Buffer.byteLength(text) > LOG_LIMIT_BYTES ? `${text.slice(0, LOG_LIMIT_BYTES - size)}\n[log truncated]\n` : text;
    await appendFile(file, chunk, "utf8");
  }

  async readLog(id: string, tailBytes = 64 * 1024): Promise<string> {
    try {
      const text = await readFile(join(this.taskDirectory(id), "executor.log"), "utf8");
      return text.length > tailBytes ? text.slice(-tailBytes) : text;
    } catch { return ""; }
  }

  async readArtifact(id: string, name: string): Promise<string> {
    return readFile(join(this.taskDirectory(id), name), "utf8");
  }

  async writeArtifact(id: string, name: string, content: string): Promise<string> {
    const file = join(this.taskDirectory(id), name);
    await mkdir(this.taskDirectory(id), { recursive: true });
    await writeFile(file, content, "utf8");
    return file;
  }

  /** Writes to one file are serialized; rename keeps a crash from leaving half a document. */
  private writeJson(file: string, value: unknown): Promise<void> {
    const serialized = JSON.stringify(value, null, 2);
    const previous = this.writes.get(file) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      await mkdir(join(file, ".."), { recursive: true });
      const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, serialized, "utf8");
      for (let attempt = 0; ; attempt += 1) {
        try { await rename(temporary, file); return; }
        catch (error) {
          // Windows refuses a rename while an antivirus or reader holds the target briefly.
          if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            await rm(temporary, { force: true });
            throw error;
          }
          await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)));
        }
      }
    });
    this.writes.set(file, next);
    void next.finally(() => { if (this.writes.get(file) === next) this.writes.delete(file); }).catch(() => undefined);
    return next;
  }
}
