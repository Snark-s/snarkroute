import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { serverDataPath } from "../server-paths";

/**
 * A provider that did not answer in time used to vanish from the catalog without a word: 63 image models became 31 and
 * nobody was told (22.12.2026). Its last good list is kept, on disk too, and the silence is named.
 */
export type CatalogSourceIssue = {
  id: string; label: string; types: string[]; error: string; since: string;
  /** When the list shown instead was read; absent when there is nothing to show. */
  shownFrom?: string; models: number;
};
type Known = { at: string; models: unknown[] };

const KEEP_MS = 7 * 24 * 60 * 60_000;
const known = new Map<string, Known>();
const pending = new Map<string, Promise<unknown[]>>();
const issues = new Map<string, CatalogSourceIssue>();
const fileOf = (id: string) => serverDataPath("cache", "provider-models", `${id.replace(/[^a-z0-9_-]/gi, "_")}.json`);

async function lastGood(id: string, now: number): Promise<Known | undefined> {
  let value = known.get(id);
  if (!value) {
    try {
      const saved = JSON.parse(await readFile(fileOf(id), "utf8")) as Known;
      if (Array.isArray(saved.models) && Number.isFinite(Date.parse(saved.at))) { value = saved; known.set(id, saved); }
    } catch { /* never read before */ }
  }
  return value && now - Date.parse(value.at) <= KEEP_MS ? value : undefined;
}

async function save(id: string, value: Known): Promise<void> {
  known.set(id, value);
  const file = fileOf(id), temporary = `${file}.${process.pid}.tmp`;
  try { await mkdir(dirname(file), { recursive: true }); await writeFile(temporary, JSON.stringify(value), "utf8"); await rename(temporary, file); }
  catch { /* memory still holds it; the disk copy only helps the first reading after a restart */ }
}

/** Reads one provider list. On silence or an error the last good list answers, and the issue stays until a good answer. */
export async function rememberedProviderModels<T>(source: { id: string; label: string; types: string[] }, load: () => Promise<T[]>, timeoutMs: number, now: () => number = Date.now): Promise<T[]> {
  // A slow provider is asked once, not once more by every reader; its late answer is still good for the next one.
  let request = pending.get(source.id) as Promise<T[]> | undefined;
  if (!request) {
    request = Promise.resolve().then(load).then(async models => {
      if (!models.length && (await lastGood(source.id, now()))?.models.length) throw new Error("вернул пустой список");
      if (models.length) await save(source.id, { at: new Date(now()).toISOString(), models });
      issues.delete(source.id);
      return models;
    }).finally(() => pending.delete(source.id));
    request.catch(() => undefined);
    pending.set(source.id, request);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`не ответил за ${Math.round(timeoutMs / 100) / 10} с`)), timeoutMs); })]);
  } catch (error) {
    const kept = await lastGood(source.id, now());
    issues.set(source.id, { ...source, error: (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200),
      since: issues.get(source.id)?.since ?? new Date(now()).toISOString(), ...(kept ? { shownFrom: kept.at } : {}), models: kept?.models.length ?? 0 });
    return (kept?.models ?? []) as T[];
  } finally { if (timer) clearTimeout(timer); }
}

export function catalogSourceIssues(): CatalogSourceIssue[] { return [...issues.values()]; }

/** One sentence for a person. */
export function catalogIssueText(issue: CatalogSourceIssue): string {
  return `${issue.label}: ${issue.error}. ${issue.shownFrom
    ? `Показан его прежний список от ${new Date(issue.shownFrom).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", dateStyle: "short", timeStyle: "short" })} МСК, моделей ${issue.models}.`
    : "Его моделей в каталоге сейчас нет."}`;
}
