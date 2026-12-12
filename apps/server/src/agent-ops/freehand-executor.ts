import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { parse } from "node:path";
import { createInterface } from "node:readline";
import type { AdvancedModel, AdvancedTransport } from "./advanced-executors";
import type { ExecutorAdapter, ExecutorOutcome, ExecutorProbe, ExecutorProfile, ExecutorRunContext } from "./executors";
import type { AgentTask, FailureClass } from "./types";

const IMAGE = "snarkroute-freehand:0.1.4";
const HOME = "snarkroute-freehand-home:/freehand-home";
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const flags = ["--rm", "--pull=never", "--init", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--memory=3g", "--cpus=2", "--pids-limit=256"];
const kinds = ["code_edit", "code_review", "analysis", "text"] as const;
export const FREEHAND_ID = "freehand_cli";

type CommandResult = { code: number; text: string };
function docker(args: string[], timeout = 15000): Promise<CommandResult> {
  return new Promise(resolve => {
    execFile("docker.exe", args, { timeout, windowsHide: true, maxBuffer: 512 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      resolve({ code: error ? typeof error.code === "number" ? error.code : 1 : 0, text: (stdout || "") + (stderr || "") });
    });
  });
}
// A failed docker run can leave a Created container even with --rm. Fixed names
// and single-flight probes bound accumulation even when the daemon stops starting containers.
const PROBE_BACKOFF_MS = 10 * 60_000;
let cliBlockedUntil = 0;
let cliFlight: { kind: "status" | "models"; promise: Promise<CommandResult> } | undefined;
async function cli(args: ["status" | "models"]): Promise<CommandResult> {
  const kind = args[0];
  if (cliFlight) {
    if (cliFlight.kind === kind) return cliFlight.promise;
    await cliFlight.promise;
    return cli(args);
  }
  if (Date.now() < cliBlockedUntil) return { code: 1, text: "Docker probe cooling down after failure" };
  const name = "snarkroute-freehand-probe-" + kind;
  const run = async () => {
    const result = await docker(["run", ...flags, "--name", name, "--label", "snarkroute.freehand.probe=" + kind,
      ...(kind === "status" ? ["--network", "none"] : []), "-v", HOME, IMAGE, kind]);
    if (result.code !== 0) {
      cliBlockedUntil = Date.now() + PROBE_BACKOFF_MS;
      // Never kill a running container or remove a container that is not our probe.
      const inspect = await docker(["inspect", "--format", '{{.State.Status}} {{index .Config.Labels "snarkroute.freehand.probe"}}', name], 3000);
      if (inspect.code === 0 && new RegExp("^(created|exited|dead) " + kind + "$", "m").test(inspect.text.trim())) {
        await docker(["rm", name], 3000);
      }
    }
    return result;
  };
  const promise = run();
  cliFlight = { kind, promise };
  try { return await promise; } finally { if (cliFlight?.promise === promise) cliFlight = undefined; }
}
function signedIn(text: string) {
  return /Signed in with ChatGPT/i.test(text) && /No API keys/i.test(text);
}
let probeCache: { until: number; value: ExecutorProbe } | undefined;
let probeFlight: Promise<ExecutorProbe> | undefined;
let modelCache: { until: number; value: AdvancedModel[] } | undefined;
export function parseFreehandModels(text: string): AdvancedModel[] {
  return text.split(/\r?\n/).flatMap(line => {
    const match = /^\s*([a-zA-Z0-9][a-zA-Z0-9_.:-]*)\s+\(([^)]+)\)\s*$/.exec(line);
    return match ? [{ id: match[1]!, label: match[2]!, efforts: [...EFFORTS], defaultEffort: "medium", available: true,
      description: "Модель из каталога Freehand; допустимость конкретного уровня reasoning подтверждает провайдер при запуске." }] : [];
  });
}
export async function freehandModels(): Promise<AdvancedModel[]> {
  if (modelCache && Date.now() < modelCache.until) return modelCache.value;
  const result = await cli(["models"]);
  if (result.code !== 0) throw new Error("Не удалось прочитать каталог моделей Freehand (Docker/авторизация).");
  const models = parseFreehandModels(result.text);
  if (!models.length) throw new Error("Freehand не сообщил ни одной модели.");
  modelCache = { until: Date.now() + 60000, value: models };
  return models;
}
export function freehandTransport(): AdvancedTransport {
  return { executorId: FREEHAND_ID, transport: "Freehand CLI в Docker, подписка ChatGPT", models: freehandModels };
}
export function freehandPermissionProblem(task: Pick<AgentTask, "spec">, workspace?: string): string | undefined {
  const spec = task.spec;
  if (spec.effects?.length || spec.requirements?.kind === "agent_tool") return "Freehand пока не выполняет внешние действия и задачи с журналом эффектов.";
  if (spec.permissions?.shell !== "workspace" || spec.permissions?.network !== true) return "Для Freehand владелец должен явно разрешить Bash в рабочей папке и сеть. Ограничения shell=none/tests и network=false этим контейнером не поддерживаются.";
  if (spec.requirements?.kind === "code_edit" && !workspace) return "Для изменения кода Freehand нужна отдельная рабочая папка.";
  return undefined;
}
export function freehandFailure(message: string): FailureClass {
  if (/quota|usage limit|limit reached|insufficient_quota/i.test(message)) return "quota_exhausted";
  if (/\b429\b|rate.?limit/i.test(message)) return "rate_limited";
  if (/\b401\b|\b403\b|not signed in|not authenticated|unauthorized/i.test(message)) return "auth";
  if (/model_not_found|model.*not supported|model.*unavailable/i.test(message)) return "model_unavailable";
  if (/timeout|timed out|deadline exceeded/i.test(message)) return "timeout";
  return "process";
}
export class FreehandExecutor implements ExecutorAdapter {
  readonly id = FREEHAND_ID;
  readonly label = "Freehand (ChatGPT)";
  readonly profile: ExecutorProfile = { kinds: [...kinds], editsFiles: true, shell: true, maxContextTokens: 272000, quality: "high", pause: "none", costTier: "subscription", order: 3, explicitOnly: true, web: true, settlesAbort: true };
  async probe(force = false): Promise<ExecutorProbe> {
    if (probeFlight) return probeFlight;
    if (probeCache && Date.now() < probeCache.until && (!force || Date.now() < cliBlockedUntil)) return probeCache.value;
    const run = async () => {
    const image = await docker(["image", "inspect", "--format", "{{.Id}}", IMAGE], 5000);
    const installed = image.code === 0;
    const auth = installed ? await cli(["status"]) : undefined;
    const authenticated = !!auth && auth.code === 0 && signedIn(auth.text);
    const probeFailed = installed && auth?.code !== 0;
    const value: ExecutorProbe = { installed: installed && !probeFailed, authenticated, checkedAt: new Date().toISOString(), source: "Freehand status (Docker)",
      detail: !installed ? "Docker или образ Freehand недоступен" : probeFailed ? "Docker не запустил проверку Freehand; повтор ограничен, авторизация не проверена" : authenticated ? "Подписка ChatGPT подтверждена; отдельный остаток квоты не сообщён" : "Не подтверждён вход по подписке без API-ключей" };
    probeCache = { until: Date.now() + (probeFailed || !installed ? PROBE_BACKOFF_MS : 5 * 60_000), value }; return value;
    };
    const promise = run();
    probeFlight = promise;
    try { return await promise; } finally { if (probeFlight === promise) probeFlight = undefined; }
  }
  resourceRequest(task: AgentTask): ReturnType<ExecutorAdapter["resourceRequest"]> {
    return { class: "light", cpuSlots: 2, ramMiB: 3072, contextTokens: task.spec.requirements?.contextTokens };
  }
  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    const fail = (message: string, failureClass: FailureClass = "process"): ExecutorOutcome => ({ ok: false, failureClass, message });
    if (context.task.spec.dispatch !== "manual") return fail("Freehand доступен только по ручной отправке владельца.");
    const problem = freehandPermissionProblem(context.task, context.workdir);
    if (problem) return fail(problem);
    if (context.images?.length) return fail("Вложения-изображения пока не поддерживаются транспортом Freehand.");
    if (!context.model) return fail("Нужно явно выбрать модель Freehand.", "model_unavailable");
    const auth = await this.probe(true);
    if (!auth.installed || !auth.authenticated) return fail(auth.detail ?? "Нет подписочной авторизации.", auth.installed ? "auth" : "process");
    const models = await freehandModels().catch(() => []);
    if (!models.some(model => model.id === context.model)) return fail("Выбранная модель отсутствует в текущем каталоге Freehand.", "model_unavailable");
    if (context.effort && !EFFORTS.includes(context.effort)) return fail("Неизвестный уровень рассуждения Freehand.");
    if (context.signal.aborted) return fail("Остановлено до запуска.", "cancelled");
    let workdir: string | undefined;
    if (context.workdir) {
      try {
        workdir = await realpath(context.workdir);
        if (!(await stat(workdir)).isDirectory() || workdir === parse(workdir).root || /[,"\r\n]/.test(workdir) || workdir.startsWith("\\\\")) return fail("Нужна конкретная локальная рабочая папка без специальных символов.");
      } catch { return fail("Рабочая папка Freehand недоступна."); }
    }
    let prompt = context.prompt;
    for (const host of [context.workdir, workdir]) if (host) { prompt = prompt.split(host).join("/work").split(host.replaceAll("\\", "/")).join("/work"); }
    prompt = "Твоя рабочая папка внутри контейнера: /work. Только она подключена от Windows. Не обращайся к файлам авторизации и не выполняй внешних действий. " +
      (context.task.spec.permissions?.fileWrite === false ? "Рабочая папка подключена только для чтения. " : "") + "\n\n" + prompt;
    const name = "snarkroute-freehand-task-" + randomUUID();
    const seconds = Math.max(1, Math.ceil(context.timeoutMs / 1000));
    const args = ["run", "-i", ...flags, "--name", name, "--label", "snarkroute.executor=freehand_cli", "-v", HOME,
      ...(workdir ? ["--mount", "type=bind,source=" + workdir + ",target=/work" + (context.task.spec.permissions?.fileWrite === false ? ",readonly" : "")] : []),
      "--entrypoint", "timeout", IMAGE, "--kill-after=10s", seconds + "s", "freehand", "--provider", "openai-responses", "--model", context.model,
      ...(context.effort ? ["--effort", context.effort] : []), "--json", "-p", "-"];
    return new Promise<ExecutorOutcome>(resolve => {
      const child = spawn("docker.exe", args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let sessionId: string | undefined, summary = "", model: string | undefined, resultStatus: string | undefined, turns = 0;
      let usage: Record<string, number> | undefined, error = "", stopped: FailureClass | undefined, done = false, cleanup: Promise<CommandResult> | undefined;
      const stop = (reason: FailureClass) => {
        if (stopped) return; stopped = reason;
        cleanup = docker(["rm", "-f", name], 15000);
        void cleanup.then(() => { if (!done) child.kill(); });
      };
      const abort = () => stop("cancelled");
      const timer = setTimeout(() => stop("timeout"), context.timeoutMs);
      context.signal.addEventListener("abort", abort, { once: true });
      if (context.signal.aborted) abort();
      child.once("spawn", () => { if (child.pid) context.onPid(child.pid); if (!stopped) child.stdin.end(prompt); else child.stdin.end(); });
      child.stdin.on("error", () => {});
      const lines = createInterface({ input: child.stdout });
      const handle = (event: Record<string, any>) => {
        if (event.type === "session" && typeof event.id === "string") { sessionId = event.id; context.onSession?.(sessionId!); context.log("[freehand] сессия принята"); }
        if (event.type === "model_call") { turns++; if (turns > context.maxTurns) stop("budget"); }
        if (event.type === "tool_start") context.log("[freehand] Bash: " + (typeof event.args?.description === "string" ? event.args.description.slice(0, 160) : "вызов инструмента"));
        if (event.type === "error") error = String(event.message ?? event.error ?? "ошибка Freehand").slice(0, 2000);
        if (event.type === "result") {
          resultStatus = String(event.status ?? "");
          summary = typeof event.summary === "string" ? event.summary.slice(0, 100000) : "";
          model = typeof event.model === "string" ? event.model : undefined;
          if (event.usage) {
            usage = {};
            for (const [key, field] of [["inputTokens", "input_tokens"], ["outputTokens", "output_tokens"], ["cachedInputTokens", "cached_tokens"], ["turns", "model_calls"]]) {
              const n = event.usage[field!]; if (typeof n === "number" && Number.isFinite(n)) usage[key!] = n;
            }
          }
          if (resultStatus !== "done") error ||= String(event.error ?? event.message ?? resultStatus).slice(0, 2000);
        }
      };
      let pending = "";
      lines.on("line", line => {
        if (pending.length + line.length > 1024 * 1024) { pending = ""; return; }
        try { handle(JSON.parse(pending + line)); pending = ""; }
        catch { if (pending || line.trim().startsWith("{")) pending += line + "\n"; }
      });
      child.stderr.on("data", chunk => { error = (error + String(chunk)).slice(-4000); });
      const finish = async (code: number | null, launchError?: Error) => {
        if (done) return; done = true; clearTimeout(timer); context.signal.removeEventListener("abort", abort); lines.close();
        if (stopped || launchError || code !== 0) {
          if (cleanup) await cleanup;
          // The exact per-attempt name is ours; remove it again in case cancellation raced Docker creation.
          await docker(["rm", "-f", name], 15000);
        }
        const base = { sessionId, model, usage, provider: "chatgpt_subscription" };
        if (stopped) return resolve({ ...base, ...fail(stopped === "budget" ? "Достигнут предел модельных ходов." : "Запуск Freehand остановлен.", stopped) });
        if (launchError || code !== 0 || resultStatus !== "done") return resolve({ ...base, ...fail("Freehand завершился без подтверждённого результата: " + (launchError?.message ?? (error ? freehandFailure(error) : "нет финального события")), launchError ? "process" : freehandFailure(error)) });
        if (model && model !== context.model) return resolve({ ...base, ...fail("Фактическая модель отличается от выбранной.", "model_unavailable") });
        if (!model) return resolve({ ...base, ...fail("Freehand не сообщил фактическую модель.", "model_unavailable") });
        resolve({ ...base, ok: true, message: "Freehand завершил работу; результат передан на приёмку.", summary });
      };
      child.once("error", err => { void finish(null, err); });
      child.once("close", code => { void finish(code); });
    });
  }
}
