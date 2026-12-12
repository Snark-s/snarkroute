/**
 * D-28: dispatch transports of the advanced executors that ship with SnarkRoute — the subscription CLIs.
 * Models and reasoning efforts are read live from the CLIs themselves (`codex debug models`, `claude --help`) and the
 * subscription services' own model state; nothing here pins a model version.
 */
import type { AdvancedModel, AdvancedTransport } from "./advanced-executors";
import { AdvancedExecutors } from "./advanced-executors";
import { freehandTransport } from "./freehand-executor";
import type { ExecutorAdapter, ExecutorProbe } from "./executors";
import type { QuotaLedger } from "./quota-ledger";
import type { AgentOpsStore } from "./store";
import type { AgentTask } from "./types";
import { AgentOpsError, type AgentTaskService, type DispatchRequest } from "./tasks";

export function codexTransport(): AdvancedTransport {
  return { executorId: "codex_cli", transport: "Codex CLI по подписке ChatGPT (codex exec)", models: async () => {
    const { chatGptSubscription, CHATGPT_DEFAULT_ALIAS } = await import("../services/chatgpt-subscription");
    const service = chatGptSubscription();
    return (await service.models()).map((model): AdvancedModel => {
      const state = service.modelState(model.alias);
      const cliDefault = model.alias === CHATGPT_DEFAULT_ALIAS;
      return { id: model.alias, label: cliDefault ? "По умолчанию Codex CLI" : model.displayName, description: model.description, efforts: model.reasoningLevels ?? [],
        defaultEffort: model.defaultReasoningLevel, available: state.available, reason: state.reason, resolvedModel: state.resolvedModel, cliDefault };
    });
  } };
}

export function claudeTransport(): AdvancedTransport {
  return { executorId: "claude_code", transport: "Claude Code CLI по подписке Claude (claude -p)", models: async () => {
    const [{ claudeSubscription }, { claudeEffortLevels }] = await Promise.all([import("../services/claude-subscription"), import("../services/claude-code-cli")]);
    const service = claudeSubscription(), efforts = await claudeEffortLevels();
    return service.aliases().map((alias): AdvancedModel => {
      const state = service.modelState(alias);
      return { id: alias, label: alias.charAt(0).toUpperCase() + alias.slice(1), description: state.resolvedModel ? `последняя фактическая модель: ${state.resolvedModel}` : "алиас Claude Code: текущая модель семейства",
        efforts, available: state.available, reason: state.reason, resolvedModel: state.resolvedModel };
    });
  } };
}

/** The registry plus the owner's dispatch: validates executor, model and effort against the live lists, then queues. */
export class AdvancedDispatch {
  readonly executors: AdvancedExecutors;
  constructor(private readonly deps: { store: AgentOpsStore; ledger: QuotaLedger; adapters: ExecutorAdapter[]; tasks: AgentTaskService; transports?: AdvancedTransport[] }) {
    this.executors = new AdvancedExecutors({ store: deps.store, ledger: deps.ledger, adapters: deps.adapters, transports: deps.transports ?? [codexTransport(), claudeTransport(), freehandTransport()],
      probes: () => deps.tasks.probeSnapshot(), refreshProbes: () => deps.tasks.refreshExecutorProbes(true),
      runningTasks: () => deps.tasks.list({ states: ["running"], limit: 1000 }).map((task: AgentTask) => ({ id: task.id, executor: task.executor })) });
  }

  async dispatch(taskId: string, identity: Parameters<AgentTaskService["startDispatch"]>[1], request: DispatchRequest) {
    const members = await this.executors.list();
    const member = members.find(item => item.id === request.executor);
    if (!member) throw new AgentOpsError("NOT_ADVANCED", `${request.executor} не в списке продвинутых исполнителей.`, {}, 400);
    if (!member.enabled) throw new AgentOpsError("DISPATCH_REFUSED", `${request.executor} отключён владельцем в настройках продвинутых исполнителей.`, {}, 409);
    const transport = this.executors.transport(request.executor);
    if (!transport) throw new AgentOpsError("DISPATCH_REFUSED", `У ${request.executor} нет адаптера передачи.`, {}, 409);
    let models: AdvancedModel[];
    try { models = await transport.models(); } catch (error) { throw new AgentOpsError("DISPATCH_REFUSED", `Список моделей ${request.executor} недоступен: ${error instanceof Error ? error.message : error}`, {}, 409); }
    const model = models.find(item => item.id === request.model);
    // The chosen model is never silently replaced: an unknown or unavailable one refuses the dispatch.
    if (!model) throw new AgentOpsError("MODEL_UNAVAILABLE", `Модели ${request.model} нет в текущем списке ${request.executor}: ${models.map(item => item.id).join(", ") || "список пуст"}.`, {}, 409);
    if (!model.available) throw new AgentOpsError("MODEL_UNAVAILABLE", `Модель ${request.model} сейчас недоступна: ${model.reason ?? "без причины от исполнителя"}.`, {}, 409);
    if (request.effort && !model.efforts.includes(request.effort)) throw new AgentOpsError("EFFORT_UNSUPPORTED", model.efforts.length ? `Уровень усилия ${request.effort} не поддерживается моделью ${request.model}: ${model.efforts.join(", ")}.` : `Модель ${request.model} не принимает выбор уровня усилия.`, {}, 400);
    // Fresh login and quota before an irreversible start (at most once a minute).
    await this.executors.refresh();
    return this.deps.tasks.startDispatch(taskId, identity, request);
  }
}

export type { ExecutorProbe };
