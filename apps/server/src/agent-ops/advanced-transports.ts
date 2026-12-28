/**
 * D-28: dispatch transports of the advanced executors that ship with SnarkRoute — the subscription CLIs.
 * Models and reasoning efforts are read live from the CLIs themselves (`codex debug models`, `claude --help`) and the
 * subscription services' own model state; nothing here pins a model version.
 */
import type { AdvancedModel, AdvancedTransport } from "./advanced-executors";
import { AdvancedExecutors } from "./advanced-executors";
import { freehandTransport } from "./freehand-executor";
import { geminiFreeTransport } from "./gemini-free-executor";
import type { ExecutorAdapter, ExecutorProbe } from "./executors";
import type { QuotaLedger } from "./quota-ledger";
import type { AgentOpsStore } from "./store";
import type { AgentTask } from "./types";
import { AgentOpsError, type AgentTaskService, type DispatchRequest } from "./tasks";
import type { AgentIdentity } from "./types";

export type AdvancedRecommendationCandidate = { executor: string; label: string; model?: string; effort?: string; available: boolean; reason: string; quota?: import("./advanced-executors").QuotaView };
export type AdvancedRecommendation = { taskKind: string; reason: string; recommended?: AdvancedRecommendationCandidate; nextCandidate?: AdvancedRecommendationCandidate; candidates: AdvancedRecommendationCandidate[] };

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
    this.executors = new AdvancedExecutors({ store: deps.store, ledger: deps.ledger, adapters: deps.adapters, transports: deps.transports ?? [codexTransport(), claudeTransport(), freehandTransport(), geminiFreeTransport()],
      probes: () => deps.tasks.probeSnapshot(), refreshProbes: () => deps.tasks.refreshExecutorProbes(true),
      runningTasks: () => deps.tasks.list({ states: ["running"], limit: 1000 }).map((task: AgentTask) => ({ id: task.id, executor: task.executor })) });
    deps.tasks.setManualDispatchValidator(request => this.validateSelection(request));
    deps.tasks.setManualDispatchChooser((named, preferred) => this.choose(named, preferred));
  }

  /** The owner named an executor in words: his named model, else the one he used for this task, else the first live one. */
  private async choose(named: { executor: string; model?: string }, preferred?: string): Promise<{ executor: string; model: string; effort?: string }> {
    const refuse = (reason: string) => new AgentOpsError("DISPATCH_REFUSED", `Переключить на ${named.executor} не удалось: ${reason}`, {}, 409);
    const member = (await this.executors.list()).find(item => item.id === named.executor), transport = this.executors.transport(named.executor);
    if (!member || !transport) throw refuse("его нет в списке продвинутых исполнителей.");
    if (!member.enabled) throw refuse("он отключён в настройках.");
    const models = await transport.models().catch(error => { throw refuse(`список моделей недоступен (${error instanceof Error ? error.message : error}).`); });
    const live = models.filter(item => item.available);
    const model = named.model ? live.find(item => item.id === named.model) : live.find(item => item.id === preferred) ?? live[0];
    if (!model) throw refuse(named.model ? `модель ${named.model} сейчас недоступна.` : "доступных моделей нет.");
    return { executor: named.executor, model: model.id, ...(model.defaultEffort && model.efforts.includes(model.defaultEffort) ? { effort: model.defaultEffort } : {}) };
  }

  private async validateSelection(request: { executor: string; model: string; effort?: string }): Promise<string | undefined> {
    const members = await this.executors.list();
    const member = members.find(item => item.id === request.executor);
    if (!member) return request.executor + " больше не входит в список продвинутых исполнителей.";
    if (!member.enabled) return request.executor + " отключён владельцем в настройках продвинутых исполнителей.";
    const transport = this.executors.transport(request.executor);
    if (!transport) return "У " + request.executor + " больше нет адаптера передачи.";
    let models: AdvancedModel[];
    try { models = await transport.models(); } catch (error) { return "Список моделей " + request.executor + " недоступен: " + (error instanceof Error ? error.message : String(error)); }
    const model = models.find(item => item.id === request.model);
    if (!model) return "Модель " + request.model + " больше не доступна в списке " + request.executor + ".";
    if (!model.available) return "Модель " + request.model + " сейчас недоступна: " + (model.reason ?? "без причины от исполнителя") + ".";
    if (request.effort && !model.efforts.includes(request.effort)) return "Уровень усилия " + request.effort + " больше не поддерживается моделью " + request.model + ".";
    return undefined;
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

  /** Deterministic, no-model-call advice: router/ladder order first, then the live advanced model catalog. */
  async recommend(taskId: string, identity: AgentIdentity, refresh = false): Promise<AdvancedRecommendation> {
    const task = this.deps.tasks.requireReadable(taskId, identity);
    const views = await this.executors.views({ refresh });
    const byId = new Map(views.map(view => [view.id, view]));
    const candidates: AdvancedRecommendationCandidate[] = [];
    for (const route of this.deps.tasks.rank(task)) {
      const view = byId.get(route.executorId);
      if (!view || !view.enabled) continue;
      const model = view.models.find(item => item.available);
      const reason = route.suitable ? (view.blocker?.reason ?? route.reasons[0] ?? "подходит по маршруту") : (route.reasons[0] ?? "не подходит по маршруту");
      candidates.push({ executor: view.id, label: view.label, ...(model ? { model: model.id, ...(model.defaultEffort && model.efforts.includes(model.defaultEffort) ? { effort: model.defaultEffort } : {}) } : {}),
        available: Boolean(route.suitable && view.available && model), reason, quota: view.quota });
    }
    const available = candidates.filter(candidate => candidate.available);
    const recommended = available[0];
    const nextCandidate = candidates.find(candidate => candidate !== recommended);
    return { taskKind: task.spec.requirements?.kind ?? "text", reason: recommended
      ? `первый доступный по общему порядку исполнителей, ${recommended.reason}. Квота взята из общего журнала.`
      : "сейчас никого: ни один подходящий исполнитель не доступен. Причины и квоты показаны ниже.",
      ...(recommended ? { recommended } : {}), ...(nextCandidate ? { nextCandidate } : {}), candidates };
  }
}

export type { ExecutorProbe };
