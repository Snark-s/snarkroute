/**
 * D-28: «Продвинутые исполнители» — a flag over the existing executor catalog, not a second catalog.
 *
 * The owner chooses which catalog executors appear in the task card's dispatch list (initially Codex and Claude Code),
 * and switches them on and off. Each one has a dispatch transport: the live list of its real models and supported
 * reasoning efforts. Status is three separate facts: registered (in the list), connected (installed and signed in),
 * available (connected, quota not exhausted, not busy). Quota comes from the shared quota ledger only.
 */
import type { ExecutorAdapter, ExecutorProbe } from "./executors";
import type { QuotaLedger } from "./quota-ledger";
import type { AgentOpsStore } from "./store";

export type AdvancedModel = { id: string; label: string; description?: string; efforts: string[]; defaultEffort?: string; available: boolean; reason?: string; resolvedModel?: string; cliDefault?: boolean };
export type AutomaticModelTier = "normal" | "strong";

/**
 * Pick an automatic Codex model from the live executor list. This is a policy
 * helper only: manual/owner model choices are handled by the caller first.
 * Keep aliases out of the selection when the CLI reports a reserve or review
 * entry; those are not general-purpose automatic work models. The CLI-default
 * alias is out too: it means «no -m flag», not a model name, and `codex exec -m default`
 * would fail. With no concrete model left this returns undefined and the caller
 * keeps the previous behaviour — run without `-m`.
 */
export function selectAutomaticModel(models: readonly AdvancedModel[], tier: AutomaticModelTier): AdvancedModel | undefined {
  const available = models.filter(model => model.available && !model.cliDefault && !/^default$/i.test(model.id) && !/reserve|auto.?review/i.test(model.id));
  if (tier === "normal") return available.find(model => /luna/i.test(model.id)) ?? available.find(model => !/sol|terra/i.test(model.id)) ?? available[0];
  return available.find(model => /sol/i.test(model.id))
    ?? available.find(model => /terra/i.test(model.id))
    ?? available.find(model => !/luna/i.test(model.id))
    ?? available[0];
}
export type AdvancedTransport = { executorId: string; transport: string; models(): Promise<AdvancedModel[]> };
export type AdvancedMember = { id: string; enabled: boolean; addedAt: string };
export type QuotaWindowView = { id: string; label: string; usedPercent: number | null; remainingPercent: number | null; resetsAt: string | null; observedAt: string | null; stale: boolean };
export type QuotaView = {
  /** "plan": one subscription quota shared by all the executor's models; "none": the provider reports nothing we can show. */
  scope: "plan" | "none"; state: "reported" | "exhausted" | "rate_limited" | "unknown"; windows: QuotaWindowView[];
  exhausted: boolean; resetsAt: string | null; source: string | null; observedAt: string | null; note: string;
};
export type AdvancedExecutorView = {
  id: string; label: string; enabled: boolean; transport: string;
  registered: true; connected: boolean; available: boolean;
  /** The single reason the executor cannot take a dispatch now, by kind. */
  blocker?: { kind: "disabled" | "not_connected" | "auth" | "quota" | "busy" | "limit" | "no_transport"; reason: string; retryAt?: string };
  connection: { installed: boolean | null; authenticated: boolean | null; detail?: string; checkedAt?: string };
  busy: { activeRuns: number; limit: number; tasks: string[] };
  quota: QuotaView;
  /** The automatic-work reserve (owner pause / usage cap): shown as a note, it never blocks the owner's own dispatch. */
  automationNote?: string;
  models: AdvancedModel[]; modelsError?: string;
};

export const DEFAULT_ADVANCED_EXECUTORS = ["codex_cli", "claude_code"];
const QUOTA_STALE_MS = 30 * 60_000;
const STATE = "advanced-executors";

/** Transport for a queue executor without a model list of its own: its one current model, no effort choice. */
export function genericTransport(adapter: ExecutorAdapter, probe: () => ExecutorProbe | undefined): AdvancedTransport {
  return { executorId: adapter.id, transport: "очередь SnarkRoute (CLI исполнителя)", models: async () => {
    const model = probe()?.model;
    return [{ id: model ?? "default", label: model ?? "Модель исполнителя по умолчанию", efforts: [], available: true, cliDefault: !model }];
  } };
}

export class AdvancedExecutors {
  private members?: AdvancedMember[];
  private added: { freehandAdded?: boolean; geminiFreeAdded?: boolean } = {};
  private refreshAt = 0;
  constructor(private readonly deps: {
    store: Pick<AgentOpsStore, "readState" | "writeState">; ledger: QuotaLedger; adapters: ExecutorAdapter[];
    transports: AdvancedTransport[]; probes: () => Map<string, ExecutorProbe>; refreshProbes: () => Promise<void>;
    runningTasks: () => Array<{ id: string; executor?: string }>; now?: () => number;
  }) {}

  private now() { return this.deps.now?.() ?? Date.now(); }

  async list(): Promise<AdvancedMember[]> {
    if (!this.members) {
      const saved = await this.deps.store.readState<{ executors?: AdvancedMember[]; freehandAdded?: boolean; geminiFreeAdded?: boolean }>(STATE, {});
      this.members = Array.isArray(saved.executors) ? saved.executors.filter(member => typeof member?.id === "string") : DEFAULT_ADVANCED_EXECUTORS.map(id => ({ id, enabled: true, addedAt: new Date(this.now()).toISOString() }));
      // Added to the owner's list once; if he removes one later, it stays removed.
      this.added = { freehandAdded: saved.freehandAdded, geminiFreeAdded: saved.geminiFreeAdded };
      const fresh = ([["freehand_cli", "freehandAdded"], ["gemini_free", "geminiFreeAdded"]] as const).filter(([id, mark]) => !this.added[mark] && this.deps.adapters.some(adapter => adapter.id === id));
      for (const [id, mark] of fresh) {
        if (!this.members.some(member => member.id === id)) this.members.push({ id, enabled: true, addedAt: new Date(this.now()).toISOString() });
        this.added[mark] = true;
      }
      if (fresh.length) await this.deps.store.writeState(STATE, { executors: this.members, ...this.added });
    }
    return structuredClone(this.members);
  }

  /** Owner settings: add, remove, enable or disable a catalog executor in the advanced list. */
  async change(action: "add" | "remove" | "enable" | "disable", id: string): Promise<AdvancedMember[]> {
    const members = await this.list();
    if (!this.deps.adapters.some(adapter => adapter.id === id)) throw new Error(`Исполнителя ${id} нет в каталоге SnarkRoute: сначала подключите его штатно (docs/CONNECTING-NEW-ENTITY.md).`);
    const index = members.findIndex(member => member.id === id);
    if (action === "add") { if (index < 0) members.push({ id, enabled: true, addedAt: new Date(this.now()).toISOString() }); }
    else if (index < 0) throw new Error(`${id} нет в списке продвинутых исполнителей.`);
    else if (action === "remove") members.splice(index, 1);
    else members[index].enabled = action === "enable";
    this.members = members;
    await this.deps.store.writeState(STATE, { executors: members, ...this.added, freehandAdded: true });
    return structuredClone(members);
  }

  /** Catalog executors that may be added (the dispatch list itself never hard-codes them). */
  candidates(members: AdvancedMember[]): Array<{ id: string; label: string; hasModelList: boolean }> {
    return this.deps.adapters.filter(adapter => !members.some(member => member.id === adapter.id) && adapter.profile.editsFiles && (!adapter.profile.gatewayManaged || adapter.id === "gemini_free"))
      .map(adapter => ({ id: adapter.id, label: adapter.label, hasModelList: this.deps.transports.some(transport => transport.executorId === adapter.id) }));
  }

  transport(id: string): AdvancedTransport | undefined {
    const adapter = this.deps.adapters.find(item => item.id === id);
    if (!adapter) return undefined;
    return this.deps.transports.find(transport => transport.executorId === id) ?? genericTransport(adapter, () => this.deps.probes().get(id));
  }

  /** Fresh probes (and with them the providers' free quota reads) at most once a minute. */
  async refresh(force = false): Promise<void> {
    if (!force && this.now() < this.refreshAt) return;
    this.refreshAt = this.now() + 60_000;
    await this.deps.refreshProbes().catch(() => undefined);
  }

  async views(options: { refresh?: boolean } = {}): Promise<AdvancedExecutorView[]> {
    if (options.refresh) await this.refresh(true);
    const members = await this.list();
    return Promise.all(members.map(member => this.view(member)));
  }

  async view(member: AdvancedMember): Promise<AdvancedExecutorView> {
    const adapter = this.deps.adapters.find(item => item.id === member.id);
    const probe = this.deps.probes().get(member.id);
    const running = this.deps.runningTasks().filter(task => task.executor === member.id).map(task => task.id);
    const limit = this.deps.ledger.limits.maxConcurrentPerExecutor[member.id] ?? 1;
    const quota = quotaView(this.deps.ledger, member.id, this.now());
    const base = { id: member.id, label: adapter?.label ?? member.id, enabled: member.enabled, registered: true as const,
      busy: { activeRuns: this.deps.ledger.activeRuns(member.id), limit, tasks: running }, quota,
      connection: { installed: probe ? probe.installed : null, authenticated: probe ? probe.authenticated : null, detail: probe?.detail, checkedAt: probe?.checkedAt } };
    if (!adapter) return { ...base, transport: "нет адаптера", connected: false, available: false, models: [], blocker: { kind: "no_transport", reason: "Исполнителя больше нет в каталоге SnarkRoute." } };
    const transport = this.transport(member.id)!;
    let models: AdvancedModel[] = [], modelsError: string | undefined;
    try { models = await transport.models(); } catch (error) { modelsError = error instanceof Error ? error.message : String(error); }
    models = models.map(model => { const limit = this.deps.ledger.modelLimit?.(member.id, model.id); return limit ? { ...model, description: `${model.description ? `${model.description}; ` : ""}лимит модели закрыт до ${limit.until}` } : model; });
    const connected = Boolean(probe?.installed) && probe?.authenticated !== false;
    const availability = this.deps.ledger.ownerAvailability(member.id);
    const blocker: AdvancedExecutorView["blocker"] = !member.enabled ? { kind: "disabled", reason: "Отключён владельцем в настройках продвинутых исполнителей." }
      : !probe ? { kind: "not_connected", reason: "Подключение ещё не проверено." }
      : !probe.installed ? { kind: "not_connected", reason: probe.detail ?? "Не установлен." }
      : probe.authenticated === false ? { kind: "auth", reason: probe.detail ?? "Требуется вход по подписке." }
      : !availability.usable ? { kind: availability.kind ?? "limit", reason: availability.reason ?? "Недоступен.", retryAt: availability.retryAt }
      : undefined;
    const automation = availability.automation && !availability.automation.usable ? `Для автоматической работы: ${availability.automation.reason}` : undefined;
    return { ...base, transport: transport.transport, connected, available: !blocker, ...(blocker ? { blocker } : {}), ...(automation ? { automationNote: automation } : {}), models, ...(modelsError ? { modelsError } : {}) };
  }
}

/** Remaining quota per window from the shared ledger; unknown and stale are said, never turned into numbers. */
export function quotaView(ledger: Pick<QuotaLedger, "view">, executorId: string, now = Date.now()): QuotaView {
  const entry = ledger.view(executorId);
  const raw = entry.quota;
  const windows: QuotaWindowView[] = (raw.windows ?? []).filter(window => Number.isFinite(window.usedPercent)).map(window => {
    const stale = !window.observedAt || now - Date.parse(window.observedAt) > QUOTA_STALE_MS;
    const used = Math.max(0, Math.min(100, window.usedPercent));
    return { id: window.id, label: window.label, usedPercent: used, remainingPercent: 100 - used, resetsAt: window.resetsAt ?? null, observedAt: window.observedAt ?? null, stale };
  }).sort((a, b) => (a.id === "five_hour" ? 0 : a.id === "week" ? 1 : 2) - (b.id === "five_hour" ? 0 : b.id === "week" ? 1 : 2));
  const exhaustedWindow = windows.find(window => window.remainingPercent === 0 && (!window.resetsAt || Date.parse(window.resetsAt) > now));
  const state = raw.state === "exhausted" || raw.state === "rate_limited" ? raw.state : exhaustedWindow ? "exhausted" : windows.length && !entry.quotaStale && raw.state === "reported" ? "reported" : windows.length ? (raw.state === "unknown" ? "unknown" : "reported") : "unknown";
  return {
    scope: windows.length || raw.observedAt ? "plan" : "none", state, windows,
    exhausted: state === "exhausted" || Boolean(exhaustedWindow), resetsAt: (exhaustedWindow?.resetsAt ?? raw.resetsAt) || null,
    source: raw.source ?? null, observedAt: raw.observedAt ?? null,
    note: windows.length ? "Одна квота подписки на все модели исполнителя (отчёт провайдера о всём тарифе)." : "Провайдер не сообщил остаток квоты: данных нет."
  };
}
