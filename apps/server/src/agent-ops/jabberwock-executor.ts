import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import type { ExecutorAdapter, ExecutorOutcome, ExecutorProbe, ExecutorProfile, ExecutorRunContext, LocalTextModel } from "./executors";
import type { AgentTask } from "./types";

/**
 * D5: the Jabberwock Supervisor as an executor. A task becomes a Jabberwock task with a one-step route
 * in the project whose root is the task's workspace; the route runs on Jabberwock's own local models
 * and its own verification. It is opt-in only: the router picks it when a task names executor
 * "jabberwock" until this model has passed an accepted workspace/tool probe.
 */
type RouteStatus = "pending" | "running" | "blocked" | "completed" | "failed" | "cancelled";
export type WorkspaceProof = { passed: boolean; taskId: string; at: string };
export const workspaceProofKey = (model: LocalTextModel) => `workspace:${model.provider}:${model.providerModelId}:${model.runtimeId}:v2`;
type ExecutionEvidence = { runId: string; model: string; status: string; phase?: unknown; startedAt?: string; modelCalls: number; modelResponses?: number; tools: unknown };
/** Jabberwock tools confined to the project root (atomic-tools.ts); only shell.exec can reach beyond it. */
const WORKSPACE_TOOLS = new Set(["fs.list", "fs.search", "fs.read", "fs.inspect", "fs.write", "fs.patch", "git.status", "git.diff"]);
/**
 * True when every recorded tool call of the route is a workspace-confined tool: the attempt provably did nothing
 * outside the workspace (14–18.11.2026: four Tove tasks with only refused fs.read calls parked as unknown_outcome).
 * Unreadable or missing evidence is not proof.
 */
export function workspaceOnly(evidence: ExecutionEvidence[] | undefined): boolean {
  if (!Array.isArray(evidence) || !evidence.length) return false;
  return evidence.every(run => Array.isArray(run.tools) && run.tools.every(tool =>
    typeof (tool as { name?: unknown })?.name === "string" && WORKSPACE_TOOLS.has((tool as { name: string }).name)));
}
/** Route stops that only mean "Jabberwock's own verifier did not accept", not an external decision or a resource wait. */
const VERIFIER_ONLY = new Set(["verification_unknown", "verification_exhausted", "max_attempts"]);
/** The route actually did something: at least one successful tool call. */
function acted(evidence: ExecutionEvidence[] | undefined): boolean {
  return Array.isArray(evidence) && evidence.some(run => Array.isArray(run.tools) && run.tools.some(tool => (tool as { success?: unknown })?.success === true));
}
export type JabberwockRuntime = {
  memory: {
    list_projects(): Array<{ id: string; root_path: string }>;
    create_project(input: { name: string; description?: string; root_path: string }): { id: string };
    create_task(input: { project_id: string; title: string; original_request: string }): { id: string };
  };
  runner: {
    create_route(input: { taskId: string; autoStart?: boolean; executionConfig?: Record<string, unknown>; steps: Array<{ title: string; instruction: string; acceptanceCriteria: string[]; maxAttempts?: number }> }): { id: string; status: string };
    start_route?(routeId: string): unknown;
    continue_route?(input: { routeId: string; resolution: string; additionalAttempts?: number }): unknown;
    get_route_state(routeId: string): { status: string; summary?: string | null; blockedReason?: unknown; completedSteps: number; totalSteps: number; changedFiles: string[]; executionEvidence?: ExecutionEvidence[] };
    cancel_route(routeId: string): unknown;
  };
};

let registered: JabberwockRuntime | undefined;
/** app.ts registers the runtime once the Jabberwock memory and Supervisor bridge are open. */
export function registerJabberwockRuntime(runtime: JabberwockRuntime | undefined): void { registered = runtime; }

const sameRoot = (a: string, b: string) => resolve(a).toLowerCase().replace(/[\\/]+$/, "") === resolve(b).toLowerCase().replace(/[\\/]+$/, "");
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;

export class JabberwockExecutor implements ExecutorAdapter {
  readonly id = "jabberwock";
  readonly label = "Jabberwock Supervisor (локальные модели)";
  readonly profile: ExecutorProfile = { kinds: ["code_edit", "analysis", "text"], editsFiles: true, shell: true, maxContextTokens: 32_768, quality: "normal",
    pause: "stage_boundary", costTier: "local", order: 50, permissionBase: "local_route", explicitOnly: true, automaticAfterVerification: true };

  constructor(private readonly deps: { runtime?: () => JabberwockRuntime | undefined; pollMs?: number; pickModel?: () => Promise<LocalTextModel | undefined>;
    proof?: (key: string) => Promise<WorkspaceProof | undefined>; saveProof?: (key: string, proof: WorkspaceProof) => Promise<void> } = {}) {}

  private runtime(): JabberwockRuntime | undefined { return this.deps.runtime ? this.deps.runtime() : registered; }

  async probe(): Promise<ExecutorProbe> {
    const model = await this.deps.pickModel?.();
    const proof = model ? await this.deps.proof?.(workspaceProofKey(model)) : undefined;
    const ready = Boolean(this.runtime()) && (!this.deps.pickModel || Boolean(model));
    return { installed: ready, authenticated: null, checkedAt: new Date().toISOString(), source: "jabberwock supervisor",
      model: model?.providerModelId, runtimeId: model?.runtimeId, maxContextTokens: model?.contextTokens, workspaceVerified: proof?.passed === true, verificationTaskId: proof?.taskId, verificationAt: proof?.at,
      detail: !this.runtime() ? "Jabberwock Supervisor не запущен в этом сервере." : !ready ? "В живом каталоге нет доступной локальной текстовой модели." : proof?.passed ? "Чтение, правка и запуск тестов подтверждены принятой задачей." : "Оболочка обнаружена; работа этой модели с файлами и тестами ещё не подтверждена." };
  }

  resourceRequest(task: AgentTask, probe?: ExecutorProbe): ReturnType<ExecutorAdapter["resourceRequest"]> {
    return { class: probe?.runtimeId ? "heavy" : "light", runtimeId: probe?.runtimeId, modelId: probe?.model, cpuSlots: 1, ramMiB: 256, contextTokens: task.spec.requirements?.contextTokens };
  }

  async accepted(task: AgentTask): Promise<void> {
    if (task.state !== "verified" || !task.spec.idempotencyKey?.startsWith("local-workspace-proof:")) return;
    const model = await this.deps.pickModel?.();
    if (!model) return;
    const attempts = task.attempts.filter(attempt => attempt.executor === this.id && attempt.model?.replace(/^local_openai:/, "") === model.providerModelId);
    const tools = attempts.flatMap(attempt => attempt.toolCalls ?? []).filter(call => call.ok);
    if (!tools.some(call => call.tool === "fs.read") || !tools.some(call => ["fs.patch", "fs.write"].includes(call.tool))
      || !tools.some(call => { const result = call.result as Record<string, unknown>; return call.tool === "shell.exec" && result?.source === "package_process" && result?.exitCode === 0 && result?.script === "test"; })) return;
    await this.deps.saveProof?.(workspaceProofKey(model), { passed: true, taskId: task.id, at: new Date().toISOString() });
  }

  async run(context: ExecutorRunContext): Promise<ExecutorOutcome> {
    const runtime = this.runtime();
    if (!runtime) return { ok: false, failureClass: "model_unavailable", message: "Jabberwock Supervisor не запущен." };
    if (!context.workdir) return { ok: false, failureClass: "process", message: "Jabberwock работает только в рабочей папке проекта (workspace)." };
    const spec = context.task.spec;
    const saved = context.task.executorState?.[this.id] ?? {};
    let routeId = typeof saved.routeId === "string" ? saved.routeId : "";
    let inputPath = typeof saved.inputPath === "string" ? saved.inputPath : undefined;
    let modelRef = typeof saved.modelRef === "string" ? saved.modelRef : undefined;
    const attemptNumber = context.task.attempts?.at(-1)?.n ?? 1;
    const receiptIds = new Set(saved.receiptAttempt === attemptNumber && Array.isArray(saved.receiptIds) ? saved.receiptIds.map(String) : []);
    let waitingForResources = saved.waitingForResources === true;
    const checkpoint = () => context.checkpoint?.({ ...saved, routeId, inputPath, modelRef, waitingForResources, receiptAttempt: attemptNumber, receiptIds: [...receiptIds] });
    try {
      if (!routeId) {
      const model = await this.deps.pickModel?.();
      if (this.deps.pickModel && !model) return { ok: false, failureClass: "model_unavailable", message: "Локальная модель больше не доступна в каталоге." };
      if (context.expectedModel && model?.providerModelId !== context.expectedModel) return { ok: false, failureClass: "model_unavailable", message: "Модель изменилась после выдачи резерва. Требуется новый выбор и резерв." };
      modelRef = model ? `model://${model.provider}/${model.providerModelId}` : undefined;
      if (model && spec.permissions?.fileWrite === false && context.prompt.length + context.brief.length > 4_000) return { ok: false, failureClass: "model_unavailable", message: "Полный контекст превышает размер инструкции локальной оболочки, а запись файла контекста запрещена. Нужны подготовленные входные файлы или другой исполнитель." };
      if (model && spec.permissions?.fileWrite !== false && context.prompt.length + context.brief.length > 3_500) {
        const root = await realpath(context.workdir);
        let packetDirectory = root;
        for (const part of [".snarkroute", "agent-context"]) {
          packetDirectory = join(packetDirectory, part);
          await mkdir(packetDirectory).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
          const actualDirectory = await realpath(packetDirectory), rel = relative(root, actualDirectory);
          if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error("Папка контекста выходит из workspace.");
          packetDirectory = actualDirectory;
        }
        inputPath = join(".snarkroute", "agent-context", `${context.task.id}.md`);
        await writeFile(join(root, inputPath), `${context.prompt}\n\n${context.brief}`, { encoding: "utf8", flag: "wx" }).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
      }
      const project = runtime.memory.list_projects().find(item => sameRoot(item.root_path, context.workdir!))
        ?? runtime.memory.create_project({ name: basename(context.workdir) || "workspace", description: "Создан Диспетчером задач агентов", root_path: context.workdir });
      const jwTask = runtime.memory.create_task({ project_id: project.id, title: clip(spec.goal.split("\n")[0] || context.task.id, 200), original_request: clip(context.prompt, 20_000) });
      const acceptance = (spec.acceptance ?? []).map(item => clip(item, 1_000)).slice(0, 20);
      const instruction = inputPath ? `Read ${inputPath.replaceAll("\\", "/")} using fs.read (line ranges for long inputs). It contains the complete task, latest owner question and permissions. Read referenced context files as needed. Carry out that task using workspace tools.\n\n${clip(spec.goal, 2_500)}` : `${context.prompt}\n\n${context.brief}`;
      const route = runtime.runner.create_route({ taskId: jwTask.id, autoStart: !runtime.runner.start_route,
        executionConfig: { runtimeMode: "agent", ...(modelRef ? { delegatedTaskId: context.task.id } : {}), permissions: spec.permissions?.fileWrite === false ? "read_only" : "read_write", shellEnabled: spec.permissions?.shell !== "none", maxToolTurns: Math.min(16, context.maxTurns),
          requiredTools: (spec.checks ?? []).flatMap(check => check.type === "tool_used" ? [check.tool] : []).slice(0, 16),
          ...(modelRef ? { routingMode: "fixed", model: modelRef, routingPolicy: { allowPaid: false, subscriptionModels: "exclude", localModels: "allow" }, toolProtocol: "json" } : {}) },
        steps: [{ title: clip(spec.goal.split("\n")[0] || "Задача", 300), instruction: clip(instruction, 4_000),
          acceptanceCriteria: acceptance.length ? acceptance : ["Цель поручения выполнена, результат описан."] }] });
      routeId = route.id;
      await checkpoint();
      context.log(`[jabberwock] маршрут ${route.id} в проекте ${project.id}`);
      }
      const existingState = runtime.runner.get_route_state(routeId);
      if (existingState.status === "blocked" && waitingForResources && runtime.runner.continue_route) {
        runtime.runner.continue_route({ routeId, resolution: "Resource/policy wait ended after the queue reacquired admission. Inspect the persisted mutation journal and actual state before any new action. Do not replay unknown effects.", additionalAttempts: 1 });
        waitingForResources = false; await checkpoint();
      } else if (existingState.status === "pending") runtime.runner.start_route?.(routeId);
    } catch (error) {
      const code = (error as { code?: string }).code;
      const message = error instanceof Error ? error.message : String(error);
      return code === "PROJECT_BUSY"
        ? { ok: false, failureClass: "process", message: `В проекте уже идёт другой маршрут Jabberwock: ${message}`, waitForResources: "jabberwock:project" }
        : { ok: false, failureClass: "process", message: `Jabberwock не принял маршрут: ${message}` };
    }

    const deadline = Date.now() + context.timeoutMs;
    const pollMs = this.deps.pollMs ?? 3_000;
    let last = "";
    for (;;) {
      if (context.signal.aborted || Date.now() > deadline) {
        try { runtime.runner.cancel_route(routeId); } catch { /* already finished or owned elsewhere */ }
        return context.signal.aborted ? { ok: false, failureClass: "cancelled", message: "Отменено; маршрут Jabberwock остановлен." }
          : { ok: false, failureClass: "timeout", message: `Маршрут Jabberwock ${routeId} не уложился во время.` };
      }
      const state = runtime.runner.get_route_state(routeId);
      for (const run of state.executionEvidence ?? []) {
        for (let index = 0; index < run.modelCalls; index++) {
          const id = `${run.runId}:model:${index}`;
          if (receiptIds.has(id)) continue;
          await context.onModelCall?.({ id, at: run.startedAt ?? new Date().toISOString(), model: run.model, provider: "local_openai", tier: "local", ok: index < (run.modelResponses ?? 0) });
          receiptIds.add(id);
        }
        for (const [index, value] of (Array.isArray(run.tools) ? run.tools : []).entries()) {
          const tool = value as Record<string, unknown>, id = `${run.runId}:tool:${index}`;
          if (receiptIds.has(id) || typeof tool.name !== "string") continue;
          await context.onToolCall?.({ id, attempt: context.task.attempts?.at(-1)?.n ?? 1, at: new Date().toISOString(), tool: tool.name, ok: tool.success === true,
            arguments: { path: tool.path, script: tool.script }, result: tool, effectKey: id });
          receiptIds.add(id);
        }
      }
      await checkpoint();
      const line = `${state.status} ${state.completedSteps}/${state.totalSteps}`;
      if (line !== last) { context.log(`[jabberwock] ${line}`); last = line; }
      const status = state.status as RouteStatus;
      if (status === "completed") {
        const files = state.changedFiles.length ? `\n\nИзменённые файлы: ${state.changedFiles.join(", ")}` : "";
        const summary = `${state.summary ?? "Маршрут Jabberwock завершён."}${files}`;
        return { ok: true, message: "Jabberwock завершил маршрут.", summary, artifactText: summary, provider: modelRef ? "local_openai" : "jabberwock", model: state.executionEvidence?.filter(run => run.modelCalls > 0).at(-1)?.model ?? modelRef };
      }
      const contained = workspaceOnly(state.executionEvidence) ? { externalEffects: "none" as const } : {};
      if (status === "failed" || status === "cancelled") return { ok: false, failureClass: status === "cancelled" ? "cancelled" : "process", message: `Маршрут Jabberwock ${routeId}: ${state.summary ?? status}`, ...contained };
      if (status === "blocked") {
        const reason = state.blockedReason as { blockedReason?: string; message?: string; code?: string } | undefined;
        if (/RESOURCE_LEASE_DENIED|AUTOMATION_POLICY_DENIED/.test(JSON.stringify(state.blockedReason))) {
          waitingForResources = true; await checkpoint();
          return { ok: false, message: "Маршрут сохранён до восстановления ресурсов или разрешения автоматической работы.", waitForResources: `Jabberwock ${routeId}: ${JSON.stringify(state.blockedReason).slice(0, 2000)}` };
        }
        // 09.12.2026: Jabberwock's own verifier is the same 8B model. On 28.11 it rejected a correct proof (calc.cjs fixed,
        // test exit 0) because it took the context-file line for a criterion. When only that verifier stands in the way
        // and the task has machine checks, the session ends and the shared Acceptor runs the immutable checks itself.
        if (reason?.code && VERIFIER_ONLY.has(reason.code) && spec.checks?.some(check => check.type !== "tool_used") && acted(state.executionEvidence)) {
          try { runtime.runner.cancel_route(routeId); } catch { /* already finished */ }
          routeId = ""; await checkpoint();
          const files = state.changedFiles.length ? `\n\nИзменённые файлы: ${state.changedFiles.join(", ")}` : "";
          const summary = `Встроенная проверка Jabberwock не подтвердила результат (${reason.code}: ${reason.blockedReason ?? "нет вердикта"}). Решает Приёмщик по неизменным проверкам задачи.${files}`;
          return { ok: true, message: "Jabberwock закончил работу; приёмку решает Приёмщик.", summary, artifactText: summary, provider: modelRef ? "local_openai" : "jabberwock",
            model: state.executionEvidence?.filter(run => run.modelCalls > 0).at(-1)?.model ?? modelRef };
        }
        return { ok: false, failureClass: "process", message: `Маршрут Jabberwock ${routeId} остановился: ${reason?.blockedReason ?? reason?.message ?? reason?.code ?? "нужно решение"}. Продолжить можно в Jabberwock (continue_route).`, ...contained };
      }
      await new Promise(done => setTimeout(done, pollMs));
    }
  }
}
