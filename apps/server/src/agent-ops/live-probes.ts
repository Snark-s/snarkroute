import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { git, killProcessTree } from "./workspace";
import type { AgentTask, TaskSpec } from "./types";

/**
 * D-33: what the Acceptor can look at by itself, free of charge and without touching the running Workshop. A probe only
 * observes: what it could not read is said in its text and never counts as a defect of the work.
 */
export const LIVE_PROBES = ["launcher_page", "executor_models", "gemini_models", "local_runtimes", "knowledge_graph"] as const;
export type LiveProbe = typeof LIVE_PROBES[number];
export const LIVE_PROBE_LABELS: Record<LiveProbe, string> = { launcher_page: "страницы на тестовой Мастерской", executor_models: "живой список моделей Codex и Claude", gemini_models: "живой список моделей Google",
  local_runtimes: "состояние локальных моделей и служб", knowledge_graph: "граф кода (graphify)" };

/** Chosen by the words of the criteria and by the changed files, never by the executor's report. */
export function liveProbesFor(spec: TaskSpec, files: string[]): LiveProbe[] {
  const text = [spec.title, ...(spec.acceptance ?? []), ...(spec.criteria ?? []).map(item => item.description)].join("\n").toLowerCase(), list = /список|списк|каталог|модел/.test(text);
  return [
    ...(files.some(path => /^apps\/launcher\/(src|index)/.test(path) && !/\.test\./.test(path)) ? ["launcher_page" as const] : []),
    ...(list && /codex|claude|\bluna\b|sonnet|opus/.test(text) ? ["executor_models" as const] : []),
    ...(list && /gemini|google/.test(text) ? ["gemini_models" as const] : []),
    ...(/(^|[^а-яё])вес(а|ов|ами)(?![а-яё])|vram|локальн[а-я]+ (модел|рантайм|служб|исполн)|runtime/.test(text) ? ["local_runtimes" as const] : []),
    ...(/graphify/.test(text) ? ["knowledge_graph" as const] : [])
  ];
}

/** Is the code graph of this copy newer than its last source change? Read only: the graph is never rebuilt here. */
export async function readKnowledgeGraph(workdir: string, files: string[]): Promise<string> {
  const path = join(workdir, "graphify-out", "graph.json"), built = await stat(path).catch(() => undefined);
  if (!built) return JSON.stringify({ observed: "graphify-out/graph.json does not exist in this working copy: the graph was not updated here." });
  const times = await Promise.all(files.filter(file => /\.([cm]?[jt]sx?|py)$/.test(file)).map(file => stat(join(workdir, file)).then(info => info.mtimeMs, () => 0)));
  const last = Math.max(0, ...times), graph = await readFile(path, "utf8").then(text => JSON.parse(text) as { nodes?: unknown[]; links?: unknown[]; edges?: unknown[] }).catch(() => undefined);
  return JSON.stringify({ graphBuiltAt: built.mtime.toISOString(), lastSourceChangeAt: last ? new Date(last).toISOString() : null, graphIsNewerThanSources: built.mtimeMs >= last, nodes: graph?.nodes?.length ?? null, edges: (graph?.links ?? graph?.edges)?.length ?? null });
}

const PRIVATE = /(^|\/)\.env|secret|credential|\.pem$|\.key$|id_rsa|token\.json$/i;
/** Places in the code that the report names: `tasks.ts:563` or «recommend() в `advanced-transports.ts`». */
export function namedPlaces(report: string): Array<{ path: string; line?: number; symbol?: string }> {
  const out = new Map<string, { path: string; line?: number; symbol?: string }>();
  for (const match of report.matchAll(/([\w./-]+\.(?:tsx?|mjs|cjs|js|py|css|md)):(\d{1,6})/g)) out.set(`${match[1]}:${match[2]}`, { path: match[1]!, line: Number(match[2]) });
  for (const match of report.matchAll(/\b(\w{3,60})\(\)`?\s+(?:в|in)\s+`?([\w./-]+\.(?:tsx?|mjs|cjs|js|py))/g)) out.set(`${match[2]}#${match[1]}`, { path: match[2]!, symbol: match[1] });
  return [...out.values()].slice(0, 14);
}

/** The Acceptor opens the named places itself: the report says where to look, the text comes from the files. */
export async function readNamedCode(workdir: string, report: string, limit = 11_500): Promise<string | undefined> {
  const places = namedPlaces(report);
  if (!places.length) return undefined;
  const tracked = (await git(workdir, ["ls-files", "-z"]).catch(() => "")).split("\0").filter(Boolean), parts: string[] = [], skipped: string[] = [];
  const share = Math.max(700, Math.floor(limit / places.length) - 120);
  for (const place of places) {
    const found = tracked.filter(path => path === place.path || path.endsWith(`/${place.path}`)), name = `${place.path}${place.line ? `:${place.line}` : `#${place.symbol}`}`;
    if (found.length !== 1 || PRIVATE.test(found[0]!)) { skipped.push(`${name} (${found.length ? "несколько таких файлов или закрытый файл" : "нет такого файла"})`); continue; }
    const lines = (await readFile(join(workdir, found[0]!), "utf8").catch(() => "")).split(/\r?\n/);
    const at = place.line ?? lines.findIndex(line => new RegExp(`\\b${place.symbol}\\b\\s*(\\(|=|<)`).test(line)) + 1;
    if (!at || at > lines.length) { skipped.push(`${name} (такого места нет)`); continue; }
    const from = Math.max(0, at - 6);
    parts.push(`--- ${found[0]} from line ${from + 1}\n${lines.slice(from, at + 34).join("\n").slice(0, share)}`);
  }
  return `Current files of the working copy at the places the report names; read by the server.\n${parts.join("\n")}${skipped.length ? `\nNot read: ${skipped.join("; ")}` : ""}`.slice(0, limit);
}

/** Pages this change adds or touches: the start page and the paths named in the changed launcher sources. */
export async function changedPages(workdir: string, files: string[]): Promise<string[]> {
  const main = await readFile(join(workdir, "apps/launcher/src/main.tsx"), "utf8").catch(() => ""), pages = new Set<string>(["/"]);
  const names = files.filter(path => /^apps\/launcher\/src\/.+\.tsx$/.test(path) && !/\.test\.|\/main\.tsx$/.test(path)).map(path => path.split("/").at(-1)!.replace(/\.tsx$/, ""));
  for (const line of main.split("\n")) {
    const path = /location\.pathname(?:\s*===\s*|\.startsWith\()"(\/[\w-]+)/.exec(line)?.[1], component = /<(\w+)/.exec(line)?.[1];
    if (!path || !component) continue;
    const source = new RegExp(`import[^;\\n]*\\b${component}\\b[^;\\n]*from "\\./([\\w./-]+)"`).exec(main)?.[1];
    if (names.some(name => name === source || name === component)) pages.add(path);
  }
  return [...pages].slice(0, 5);
}

let stand: Promise<unknown> = Promise.resolve();
/** One stand at a time: its ports are fixed in the service registry. */
export function readLauncherPages(workdir: string, files: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const turn = stand.then(() => openStand(workdir, files, env, signal));
  stand = turn.catch(() => undefined);
  return turn;
}

async function openStand(workdir: string, files: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const said = (text: string) => JSON.stringify({ notRead: text, note: "The page was not observed. This is not a defect of the work." });
  const registry = JSON.parse(await readFile(join(workdir, "service-endpoints.json"), "utf8").catch(() => "{}")) as { services?: Record<string, { port: number }> };
  const port = registry.services?.workshop_preview?.port, script = "apps/launcher/scripts/workshop-preview.mjs";
  if (!port || !await stat(join(workdir, script)).catch(() => undefined)) return said("В этой копии нет тестовой Мастерской.");
  const origin = `http://127.0.0.1:${port}`, answers = () => fetch(`${origin}/`, { signal: AbortSignal.timeout(2000) }).then(response => response.ok, () => false);
  if (await answers()) return said("Порт тестовой Мастерской занят другой копией.");
  const child = spawn(process.execPath, [script], { cwd: workdir, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", ended = false;
  const add = (chunk: unknown) => { output = (output + String(chunk)).slice(-1500); };
  child.stdout?.on("data", add); child.stderr?.on("data", add); child.once("error", error => { add(error.message); ended = true; }); child.once("close", () => { ended = true; });
  let browser: import("playwright-core").Browser | undefined;
  try {
    let ready = false;
    for (let i = 0; i < 90 && !ended && !signal?.aborted && !ready; i++) { ready = await answers(); if (!ready) await new Promise(resolve => setTimeout(resolve, 500)); }
    if (!ready || ended) return said(`Тестовая Мастерская не открылась: ${output.slice(-600)}`);
    const { chromium } = await import("playwright-core");
    const executablePath = process.env.SNARKBROWSER_EXECUTABLE || undefined;
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: "chrome" }), args: ["--disable-gpu"] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, serviceWorkers: "block" }), pages = [];
    await context.route("**/*", route => route.request().url().startsWith(`${origin}/`) || route.request().url().startsWith("data:") ? route.continue() : route.abort());
    for (const path of await changedPages(workdir, files)) {
      if (signal?.aborted) break;
      const page = await context.newPage(), errors: string[] = [], refused = new Set<string>();
      page.on("pageerror", error => errors.push(String(error).slice(0, 300)));
      page.on("response", response => { if (response.status() >= 400 && response.url().includes("/api/")) refused.add(`${response.status()} ${new URL(response.url()).pathname}`); });
      try {
        await page.goto(`${origin}${path}#owner-code=test-workshop`, { timeout: 45_000 });
        await page.waitForTimeout(3500);
        const text = (await page.locator("body").innerText()).replace(/\s*\n\s*/g, "\n");
        const controls = await page.locator("button:visible, a:visible, select:visible, textarea:visible, input:visible").count();
        await page.setViewportSize({ width: 390, height: 820 }); await page.waitForTimeout(300);
        const fits = await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1");
        pages.push({ path, scriptErrors: errors, visibleControls: controls, fitsPhoneWidth: fits, apiWithoutTestData: [...refused].slice(0, 12), visibleText: text.slice(0, 2600) });
      } catch (error) { pages.push({ path, notOpened: String(error).slice(0, 400), scriptErrors: errors }); }
      finally { await page.close().catch(() => undefined); }
    }
    return JSON.stringify({ observed: "The interface of this working copy, opened by the server in a real browser on the test Workshop: sample data, no owner keys, no network. API routes without sample data answer 503 there; that is the stand, not a defect.", pages });
  } catch (error) { return said(`Браузер не открыл тестовую Мастерскую: ${String(error).slice(0, 500)}`); }
  finally { await browser?.close().catch(() => undefined); if (child.pid && !ended) killProcessTree(child.pid); }
}

/** Facts for the owner: only live observations are left. Decided by the strong judge, checked here. */
export function onlyLiveLeft(task: AgentTask, unconfirmed: Array<{ status: string; needs?: string }>): boolean {
  return task.spec.dispatch === "manual" && unconfirmed.length > 0 && unconfirmed.every(item => item.status === "unverifiable" && item.needs === "live");
}
