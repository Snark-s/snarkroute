import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { localServiceUrl } from "./local-service-endpoints";
import { registerLocalCommandRuntime, registerLocalRuntimeController } from "./local-runtime-registry";
import { openYue2Studio, readYue2StudioStatus } from "./yue2-studio";

/**
 * Gateway from SnarkRoute's MCP to YuE2 Studio's own MCP (http://127.0.0.1:8791/mcp, ~356 tools).
 * Agents search the Studio's catalog and call a tool by name; this layer decides what may run:
 *  - read:    the Studio's readOnlyHint tools, straight through;
 *  - light:   window, player and library bookkeeping, straight through;
 *  - gpu:     every other write (songs, stems, karaoke, scores, training, voice...): runs inside the
 *             shared GPU lease `yue2_studio`, held until the Studio reports it is idle again;
 *  - blocked: deletions (destructiveHint), anything that reaches the internet (openWorldHint:
 *             downloads, installs, problem reports) and paid OpenRouter, keys, network and storage
 *             settings. The owner does those in the Studio window himself.
 */
export type StudioTool = { name: string; title?: string; description?: string; inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } };
export type StudioToolClass = { kind: "read" | "light" | "gpu" | "blocked"; reason: string };
export type StudioCallResult = { content: Array<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean };

export const YUE2_STUDIO_RUNTIME = "yue2_studio";
/** The one model set of the Studio, by which its own resident weights are recognised. */
export const YUE2_STUDIO_MODEL = "yue2-studio";
/** Measured 28.12.2026: weights and caches kept between songs take up to 6.6 GB. More than this is never credited. */
const MAX_RESIDENT_MIB = 7000;
/** Dedicated video memory of the Studio's engine as Windows counts it per program; nvidia-smi does not tell this here. */
const ENGINE_PROBE = "$ids=@(Get-Process -Name 'yue-server' -ErrorAction SilentlyContinue | ForEach-Object Id); $sum=0; foreach($id in $ids){ Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -Filter \"Name LIKE 'pid[_]$id[_]%'\" | ForEach-Object { $sum+=$_.DedicatedUsage } }; [math]::Round($sum/1MB)";
async function probeEngineMiB(): Promise<number | undefined> {
  if (process.platform !== "win32") return undefined;
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ENGINE_PROBE], { windowsHide: true, timeout: 15_000, encoding: "utf8" });
  return stdout.trim() ? Number(stdout.trim()) : undefined;
}

/**
 * The Studio keeps its models on the card after a song and does not say how much they take. Without this its own memory
 * counted as somebody else's, and every second song was refused. The engine's process is measured directly, so it does not
 * matter who opened the Studio or when SnarkRoute was restarted. An unknown size is credited as nothing.
 */
export class StudioMemory {
  private last?: { at: number; miB: number };
  private running?: Promise<number>;
  constructor(private readonly probe: () => Promise<number | undefined> = probeEngineMiB, private readonly now: () => number = Date.now) {}
  /** A fresh measurement: taken before every request for the card. */
  measure(): Promise<number> {
    return this.running ??= this.probe().catch(() => undefined).then(value => {
      const miB = value !== undefined && Number.isFinite(value) ? Math.max(0, Math.min(MAX_RESIDENT_MIB, value)) : 0;
      this.last = { at: this.now(), miB };
      return miB;
    }).finally(() => { this.running = undefined; });
  }
  /** For status polling: never waits, older than a minute counts as unknown. */
  recent(): number {
    const age = this.last ? this.now() - this.last.at : Infinity;
    if (age > 15_000) void this.measure();
    return age <= 60_000 ? this.last!.miB : 0;
  }
}
const memory = new StudioMemory();
const LIGHT = /^(ui|player|equalizer|visualizer|winamp|playlist|library|journal|studio)_|_(get|cancel|dismiss)$/;
const BLOCKED_NAME = /^(openrouter|network|problem|storage)_|_set_key$|^(settings_set|assistant_set)$/;
// Raw clicks and keys would reach every button past this policy; emptying the trash is final;
// the Studio's Activity journal records what agents did and is not theirs to clear.
const BLOCKED_UNMARKED = /^(ui_(click|type|select|press_key|scroll)|library_trash_empty|journal_clear)$/;

export function classifyStudioTool(tool: StudioTool, args: unknown = {}): StudioToolClass {
  const a = tool.annotations ?? {};
  if (a.destructiveHint) return { kind: "blocked", reason: "Удаляет или затирает данные Studio — только владелец в окне Studio." };
  if (a.openWorldHint) return { kind: "blocked", reason: "Ходит в интернет (загрузка, установка, отправка отчёта) — только владелец." };
  if (BLOCKED_NAME.test(tool.name)) return { kind: "blocked", reason: "Ключи, сеть, место хранения и платный OpenRouter — решения владельца." };
  if (BLOCKED_UNMARKED.test(tool.name)) return { kind: "blocked", reason: "Прямые клики по окну, очистка корзины и журнала действий — только владелец." };
  if (/openrouter/i.test(JSON.stringify(args ?? {}))) return { kind: "blocked", reason: "Платные модели OpenRouter через шлюз не вызываются." };
  if (a.readOnlyHint) return { kind: "read", reason: "Только чтение." };
  if (LIGHT.test(tool.name)) return { kind: "light", reason: "Окно, плеер и учёт библиотеки, без видеокарты." };
  return { kind: "gpu", reason: "Может занять видеокарту: идёт в общем резерве GPU yue2_studio до конца работы Studio." };
}

export type StudioDeps = {
  connect: () => Promise<{ listTools: () => Promise<StudioTool[]>; callTool: (name: string, args: Record<string, unknown>) => Promise<StudioCallResult>; close: () => Promise<void> }>;
  ensureRunning: () => Promise<void>;
  lease: <T>(run: () => Promise<T>) => Promise<T>;
  delay: (ms: number) => Promise<void>;
  now: () => number;
};

async function sdkConnect() {
  const client = new Client({ name: "snarkroute-yue2-studio", version: "1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(localServiceUrl("yue2_studio", "/mcp"))));
  return {
    listTools: async () => {
      const tools: StudioTool[] = []; let cursor: string | undefined;
      do { const page = await client.listTools(cursor ? { cursor } : undefined); tools.push(...page.tools as StudioTool[]); cursor = page.nextCursor; } while (cursor);
      return tools;
    },
    callTool: async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 }) as StudioCallResult,
    close: () => client.close()
  };
}

let runtimeRegistered = false;
export function registerYue2StudioRuntime() {
  if (runtimeRegistered) return;
  // Q8 set with the engine kept loaded: the Studio itself reports ~12.7 GB needed.
  registerLocalCommandRuntime({ id: YUE2_STUDIO_RUNTIME, label: "YuE2 Studio", demand: "heavy", recommendedFreeVramMiB: 12_800, recommendedRamMiB: 4096 });
  registerLocalRuntimeController(YUE2_STUDIO_RUNTIME, { status: async () => {
    const s = await readYue2StudioStatus();
    const busy = yue2StudioGateway().leaseHeld;
    const resident = s.running && s.engineReachable ? memory.recent() : 0;
    return { online: s.running, state: !s.running ? (s.status === "error" ? "error" : "stopped") : busy ? "busy" : "ready", busy,
      resourceClaim: busy ? "active" : s.engineReachable ? "resident" : "none",
      ...(resident ? { residentModelIds: [YUE2_STUDIO_MODEL], residentVramMiB: { [YUE2_STUDIO_MODEL]: resident } } : {}), detail: s.error };
  } });
  runtimeRegistered = true;
}

const defaultDeps: StudioDeps = {
  connect: sdkConnect,
  ensureRunning: async () => {
    const state = await readYue2StudioStatus();
    if (state.running) return;
    const opened = await openYue2Studio();
    if (!opened.running) throw new Error("YuE2 Studio не ответила за 30 с после запуска.");
  },
  lease: async (run) => {
    registerYue2StudioRuntime();
    const { withLocalRuntimeLease } = await import("../agent-ops");
    await memory.measure();
    return withLocalRuntimeLease(YUE2_STUDIO_RUNTIME, YUE2_STUDIO_MODEL, run);
  },
  delay: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => Date.now()
};

const MAX_HOLD_MS = 6 * 60 * 60_000;

export class Yue2StudioGateway {
  private catalog?: { at: number; tools: StudioTool[] };
  /** Set while a background lease waits for the Studio to go idle; later GPU calls join it. */
  private holding?: Promise<void>;
  constructor(private deps: StudioDeps = defaultDeps) {}

  private async session<T>(run: (c: Awaited<ReturnType<StudioDeps["connect"]>>) => Promise<T>): Promise<T> {
    await this.deps.ensureRunning();
    const client = await this.deps.connect();
    try { return await run(client); } finally { await client.close().catch(() => undefined); }
  }

  async tools(refresh = false): Promise<StudioTool[]> {
    if (!refresh && this.catalog && this.deps.now() - this.catalog.at < 5 * 60_000) return this.catalog.tools;
    const tools = await this.session(c => c.listTools());
    this.catalog = { at: this.deps.now(), tools };
    return tools;
  }

  async search(query = "", limit = 40) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const tools = (await this.tools()).filter(t => words.every(w => `${t.name} ${t.title ?? ""} ${t.description ?? ""}`.toLowerCase().includes(w)));
    const withSchema = tools.length <= 8;
    return { total: tools.length, tools: tools.slice(0, limit).map(t => ({ name: t.name, policy: classifyStudioTool(t), description: (t.description ?? "").slice(0, withSchema ? 4000 : 300), ...(withSchema ? { inputSchema: t.inputSchema } : {}) })) };
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<StudioCallResult & { policy: StudioToolClass }> {
    const tool = (await this.tools()).find(t => t.name === name) ?? (await this.tools(true)).find(t => t.name === name);
    if (!tool) throw new Error(`В YuE2 Studio нет инструмента ${name}; ищи через yue2_studio_tools.`);
    const policy = classifyStudioTool(tool, args);
    if (policy.kind === "blocked") throw new Error(`${name}: ${policy.reason}`);
    if (policy.kind !== "gpu" || this.holding) return { ...await this.session(c => c.callTool(name, args)), policy };
    return { ...await this.underLease(() => this.session(c => c.callTool(name, args))), policy };
  }

  /** Starts the call inside the lease and answers at once; the lease stays until the Studio is idle. */
  private underLease(start: () => Promise<StudioCallResult>): Promise<StudioCallResult> {
    return new Promise((resolve, reject) => {
      let answered = false;
      let release!: () => void;
      this.holding = new Promise<void>(r => { release = r; });
      this.deps.lease(async () => {
        const result = await start();
        answered = true; resolve(result);
        if (!result.isError) await this.waitIdle();
      }).catch(error => { if (!answered) reject(error); })
        .finally(() => { this.holding = undefined; release(); });
    });
  }

  private async waitIdle() {
    const until = this.deps.now() + MAX_HOLD_MS;
    while (this.deps.now() < until) {
      const waited = await this.session(c => c.callTool("studio_wait", { until: "idle", seconds: 55 })).catch(() => undefined);
      const done = (waited?.structuredContent as { done?: boolean } | undefined)?.done;
      if (done === true || !waited) return;
      await this.deps.delay(1000);
    }
  }

  get leaseHeld() { return !!this.holding; }
}

let shared: Yue2StudioGateway | undefined;
export function yue2StudioGateway(): Yue2StudioGateway { return shared ??= new Yue2StudioGateway(); }
