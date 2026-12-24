import { executorPermitted, type ExecutorAdapter, type ExecutorProbe } from "./executors";
import type { QuotaLedger } from "./quota-ledger";
import type { ResourceProfile } from "./resources";
import type { AgentIdentity } from "./types";
import { createStatusProbe } from "../services/status-probe-cache";
import { modelPurposes, type CatalogUse } from "./catalog-usage";

/**
 * One catalog of what exists and what works right now. Every entry separates
 * four facts: registered (declared in SnarkRoute), discovered (found on this
 * computer), available (usable now) and verified (a recorded successful run),
 * each with its source and time. Short entries by default, details on request.
 */

export type CatalogKind = "executor" | "model_group" | "tool_group" | "service" | "agent";
const kindByIdPrefix = new Map<string, CatalogKind>([
  ["executor", "executor"], ["models", "model_group"], ["tools", "tool_group"], ["service", "service"], ["agent", "agent"]
]);

export type CatalogStatus = {
  registered: boolean;
  discovered: boolean | null;
  available: boolean | null;
  verified: { at: string; how: string } | null;
  checkedAt?: string;
  source: string;
  detail?: string;
};

/** What each local service is for: a person looks for «картинка» or «музыка», not for a program's name. */
export const SERVICE_PURPOSE: Record<string, string> = {
  bonsai: "Локальная текстовая модель", ollama: "Локальные текстовые модели", qwen4: "Локальная текстовая модель Qwen4 35B, опытная", h3: "Генерация видео H3 на этом компьютере",
  yue2: "Генерация музыки и песен", upscale: "Повышение разрешения изображений и видео", flux3: "Генерация изображений FLUX.3", qwen_edit: "Редактирование изображений по описанию",
  stable_diffusion: "Генерация изображений Stable Diffusion", dance2music: "Движение и танец под музыку", tela: "Видео по первому и последнему кадру", tesseract: "Редактируемые 3D-сцены и рендер", wangp: "Видео по тексту на этом компьютере (WanGP)",
  unlimited_svg: "Перевод изображения в вектор SVG", buzha: "Агент Бужа: заказы, письма, поручения", factory: "Фабрика: линии цифровых товаров", tove: "Шорёк: долгие цели и отчёты", snarkbridge: "Мост для агентов: файлы, браузер, команды",
};
const SERVICE_STATE: Record<string, string> = { stopped: "остановлен", starting: "запускается", loading: "загружается", ready: "работает", busy: "занят", error: "ошибка" };

const DEMAND: Record<string, string> = { none: "видеокарта не нужна", light: "лёгкая нагрузка", heavy: "тяжёлая работа на видеокарте", exclusive: "занимает видеокарту целиком", unknown: "нагрузка не заявлена" };
const KIND_WORDS: Record<string, string> = { code_edit: "правка кода", code_review: "проверка кода", analysis: "анализ", text: "текст", agent_tool: "работа с инструментами" };
const QUALITY_WORDS: Record<string, string> = { basic: "базовое", normal: "обычное", high: "высокое" };
const QUOTA_WORDS: Record<string, string> = { reported: "по отчёту провайдера", unknown: "неизвестна", exhausted: "исчерпана", rate_limited: "ограничена частота", ok: "есть" };
const gib = (mib: number) => `${(mib / 1024).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} ГБ`;

export type CatalogEntry = {
  id: string;
  kind: CatalogKind;
  title: string;
  summary: string;
  status: CatalogStatus;
  permitted: boolean;
  cost: "local" | "subscription" | "free" | "paid_or_unknown" | "mixed" | "none";
  resources?: string;
  /** Where the work itself is done, whatever it costs. */
  place?: "local" | "cloud" | "both";
  /** Its files are on this computer. null: not checked or cannot be told without starting it; absent for the cloud. */
  installed?: boolean | null;
  /** Special abilities of single models inside a group, with their names. */
  purposes?: Array<{ purpose: string; models: string[] }>;
  /** The last recorded work, for the owner only. */
  lastUsed?: CatalogUse;
  invoke: string;
};

export type CatalogDetail = CatalogEntry & { details: Record<string, unknown> };

export type ModelGroupSource = () => Promise<Array<{ type: string; label: string; /** When the catalog behind it was read. */ checkedAt?: string; /** A provider that did not answer, in words. */ issue?: string; models: Array<{ id: string; provider: string; providerModelId: string; name: string; local: boolean; available: boolean }> }>>;
export type RuntimeSource = () => Promise<Array<{ id: string; label: string; online: boolean; discovered?: boolean; demand: string; state: string; detail?: string; recommendedFreeVramMiB?: number; recommendedRamMiB?: number; installed?: boolean | null; endpoint?: string }>>;
export type AgentAppSource = () => Promise<Array<{ id: string; title: string; summary: string; running: boolean | null; state?: string; installed?: boolean | null; invoke: string }>>;
export type ToolGroup = { id: string; title: string; summary: string; tools: string[]; available: () => Promise<boolean | null>; probe?: () => Promise<CatalogStatus>; cost: CatalogEntry["cost"]; resources: string;
  place?: CatalogEntry["place"];
  /** "same": available() already answers whether it is installed; true: a part of SnarkRoute itself. */
  installed?: "same" | true | (() => Promise<boolean | null>) };

export type CatalogDeps = {
  adapters: ExecutorAdapter[];
  probes: () => Map<string, ExecutorProbe>;
  ledger: QuotaLedger;
  profiles: () => ResourceProfile[];
  models: ModelGroupSource;
  runtimes: RuntimeSource;
  agents: AgentAppSource;
  toolGroups: ToolGroup[];
};

export class CapabilityCatalog {
  // Exposure and permissions are projected afresh. Only the concurrent model read is shared here.
  private readonly modelProbe = createStatusProbe(() => this.deps.models().catch(() => []), 0);
  private readonly runtimeProbe = createStatusProbe(() => this.deps.runtimes().catch(() => []), 0);
  private readonly toolsProbe = createStatusProbe(() => this.toolGroups(), 5_000, Date.now, 12 * 60 * 60_000); // the slow first reading is never waited for again; checkedAt tells its age
  private readonly agentsProbe = createStatusProbe(() => this.agentApps(), 5_000);

  constructor(private readonly deps: CatalogDeps) {}

  get groups(): Array<{ id: string; tools: string[] }> { return this.deps.toolGroups; }

  /** The first reading asks every program and provider and takes seconds: done once in the background after a start. */
  async warm(): Promise<void> { await Promise.allSettled([this.modelProbe.read(), this.toolsProbe.read()]); }

  async list(identity: AgentIdentity, filter: { kind?: CatalogKind; query?: string; availableOnly?: boolean } = {}): Promise<CatalogEntry[]> {
    const loaders = [
      ["executor", () => this.executors(identity)],
      ["model_group", async () => this.modelGroups(await this.modelProbe.read())],
      ["tool_group", this.toolsProbe.read],
      ["service", () => this.services()],
      ["agent", this.agentsProbe.read]
    ] as const;
    const sections = await Promise.all(loaders.filter(([kind]) => !filter.kind || filter.kind === kind).map(([, load]) => load()));
    const query = filter.query?.trim().toLowerCase();
    return sections.flat().filter(entry => (!filter.availableOnly || entry.status.available === true)
      && (!query || `${entry.id} ${entry.title} ${entry.summary}`.toLowerCase().includes(query)));
  }

  async detail(identity: AgentIdentity, id: string): Promise<CatalogDetail | undefined> {
    const kind = kindByIdPrefix.get(id.split(":", 1)[0]);
    if (!kind) return undefined;
    const models = kind === "model_group" ? await this.modelProbe.read() : undefined;
    const entries = models ? this.modelGroups(models) : await this.list(identity, { kind });
    const entry = entries.find(item => item.id === id);
    if (!entry) return undefined;
    const details: Record<string, unknown> = {};
    if (entry.kind === "executor") {
      const executorId = id.slice("executor:".length);
      const adapter = this.deps.adapters.find(item => item.id === executorId);
      details.profile = adapter?.profile;
      details.probe = this.deps.probes().get(executorId) ?? null;
      details.ledger = this.deps.ledger.view(executorId);
      details.coverage = this.deps.ledger.coverage(executorId, adapter?.profile.costTier ?? "subscription");
      details.limits = { concurrent: this.deps.ledger.limits.maxConcurrentPerExecutor[executorId] ?? 1, dailyRuns: this.deps.ledger.coverage(executorId, adapter?.profile.costTier ?? "subscription").ourLimits.dailyRuns, subscriptionUsageCapPercent: executorId.includes("claude") ? (this.deps.ledger.limits.subscriptionUsageCapPercent?.claude ?? null) : executorId.includes("codex") ? (this.deps.ledger.limits.subscriptionUsageCapPercent?.codex ?? null) : null,
        sharedSubscriptionConcurrency: this.deps.ledger.limits.maxConcurrentSubscriptionRuns };
      details.how = "agent_delegate_submit {goal, acceptance, checks, workspace, executor?: '" + executorId + "', idempotencyKey}";
    } else if (models) {
      details.models = models.find(group => `models:${group.type}` === id)?.models.slice(0, 300) ?? [];
    } else if (entry.kind === "service") {
      details.measuredProfiles = this.deps.profiles().filter(profile => profile.key.startsWith(`${id.slice("service:".length)}|`));
    } else if (entry.kind === "tool_group") {
      details.tools = this.deps.toolGroups.find(group => `tools:${group.id}` === id)?.tools ?? [];
    }
    return { ...entry, details };
  }

  private executors(identity: AgentIdentity): CatalogEntry[] {
    const probes = this.deps.probes();
    return this.deps.adapters.map(adapter => {
      const probe = probes.get(adapter.id);
      const ledger = this.deps.ledger.view(adapter.id);
      const availability = this.deps.ledger.availability(adapter.id, adapter.profile.costTier);
      const available = probe ? Boolean(probe.installed && probe.authenticated !== false && availability.usable) : null;
      const quota = adapter.profile.costTier === "subscription"
        ? ` Квота ${QUOTA_WORDS[ledger.quota.state] ?? ledger.quota.state}${ledger.quota.usedPercent !== undefined ? `: израсходовано ${ledger.quota.usedPercent}% окна` : ""}${ledger.nextAttemptAt ? `, следующая попытка ${ledger.nextAttemptAt}` : ""}.`
        : "";
      return {
        id: `executor:${adapter.id}`,
        kind: "executor" as const,
        title: adapter.label,
        summary: `${adapter.profile.kinds.map(kind => KIND_WORDS[kind] ?? kind).join(", ")}; ${adapter.profile.editsFiles ? adapter.profile.shell ? "работает с файлами и тестами" : "работает с файлами" : "только текст"}; качество ${QUALITY_WORDS[adapter.profile.quality] ?? adapter.profile.quality}.${adapter.profile.automaticAfterVerification ? probe?.workspaceVerified ? " Автоматический допуск подтверждён инструментами." : " Автоматический допуск ждёт проверки инструментами." : ""}${quota}`,
        status: {
          registered: true,
          discovered: probe ? probe.installed : null,
          available,
          verified: adapter.profile.automaticAfterVerification ? probe?.workspaceVerified && probe.verificationAt ? { at: probe.verificationAt, how: `Чтение, правка и тесты: ${probe.verificationTaskId}` } : null : ledger.lastVerifiedAt ? { at: ledger.lastVerifiedAt, how: "поручение прошло проверки" } : null,
          checkedAt: probe?.checkedAt,
          source: probe?.source ?? "ещё не проверялся",
          detail: !availability.usable ? availability.reason : probe?.detail
        },
        permitted: executorPermitted(identity.policy, adapter),
        cost: adapter.profile.costTier === "paid" ? "paid_or_unknown" as const : adapter.profile.costTier,
        place: adapter.profile.costTier === "local" ? "local" as const : "cloud" as const,
        installed: probe ? probe.installed : null,
        resources: adapter.profile.costTier === "local" ? "память и видеокарта этого компьютера, через общий диспетчер"
          : adapter.profile.costTier === "subscription" ? "1 поток процессора и диск здесь; модель в облаке по подписке"
          : adapter.profile.costTier === "free" ? "1 поток процессора и диск здесь; бесплатная облачная модель (лимиты провайдера)"
          : "1 поток процессора и диск здесь; платная облачная модель только на ступенях 3–4 лестницы в недельном лимите (D-17)",
        invoke: `agent_delegate_submit (executor: ${adapter.id} или auto)`
      };
    });
  }

  private modelGroups(groups: Awaited<ReturnType<ModelGroupSource>>): CatalogEntry[] {
    return groups.map(group => {
      const available = group.models.filter(model => model.available);
      const local = available.filter(model => model.local).length, purposes = modelPurposes(group.type, available);
      return {
        id: `models:${group.type}`,
        kind: "model_group" as const,
        title: `Модели: ${group.label}`,
        summary: `Доступно ${available.length} из ${group.models.length}, на этом компьютере ${local}.${purposes.length ? ` Отдельно умеют: ${purposes.map(item => item.purpose).join(", ")}.` : ""}`,
        place: local === available.length && local > 0 ? "local" as const : local ? "both" as const : "cloud" as const,
        ...(local ? { installed: true } : {}), ...(purposes.length ? { purposes } : {}),
        resources: local ? "локальным нужна видеокарта: память указана у их служб; облачным — только сеть" : "только сеть, модели в облаке",
        status: { registered: true, discovered: group.models.length > 0, available: available.length > 0, verified: null, checkedAt: group.checkedAt ?? new Date().toISOString(), source: "каталог моделей SnarkRoute и открытый для сетей список", ...(group.issue ? { detail: group.issue } : {}) },
        permitted: true,
        cost: local === available.length && local > 0 ? "local" : "mixed",
        invoke: group.type === "image" ? "image_generate / Model Gateway" : "models_list, затем Model Gateway"
      };
    });
  }

  private async toolGroups(): Promise<CatalogEntry[]> {
    return Promise.all(this.deps.toolGroups.map(async group => {
      const probed = group.probe ? await group.probe().catch(() => undefined) : undefined;
      const available = probed?.available ?? await group.available().catch(() => null), place = group.place ?? "local";
      const installed = group.installed === true ? true : group.installed === "same" ? available : group.installed ? await group.installed().catch(() => null) : null;
      return {
        id: `tools:${group.id}`, kind: "tool_group" as const, title: group.title, summary: group.summary,
        status: probed ?? { registered: true, discovered: available === null ? null : true, available, verified: null, checkedAt: new Date().toISOString(),
          source: available === null ? "зарегистрирован; доступность проверяется при вызове" : "живая проверка" },
        permitted: true, cost: group.cost, resources: group.resources, place, ...(place === "cloud" ? {} : { installed }), invoke: group.tools.slice(0, 6).join(", ")
      };
    }));
  }

  private async services(): Promise<CatalogEntry[]> {
    const runtimes = await this.runtimeProbe.read();
    const profiles = this.deps.profiles();
    return runtimes.map(runtime => {
      const measured = profiles.filter(profile => profile.key.startsWith(`${runtime.id}|`)).sort((a, b) => b.peakVramMiB - a.peakVramMiB)[0];
      return {
        id: `service:${runtime.id}`, kind: "service" as const, title: runtime.label,
        summary: [SERVICE_PURPOSE[runtime.id], SERVICE_STATE[runtime.state] ?? runtime.state, runtime.detail?.slice(0, 120)].filter(Boolean).join(" · "),
        status: { registered: !runtime.discovered, discovered: runtime.discovered || runtime.online ? true : runtime.installed ?? null, available: runtime.online, verified: null, checkedAt: new Date().toISOString(), source: "диспетчер локальных служб" }, place: "local" as const, installed: runtime.online ? true : runtime.installed ?? null,
        permitted: true, cost: "local" as const,
        resources: [DEMAND[runtime.demand] ?? runtime.demand,
          runtime.recommendedFreeVramMiB ? `заявлено ${gib(runtime.recommendedFreeVramMiB)} видеопамяти` : "", runtime.recommendedRamMiB ? `заявлено ${gib(runtime.recommendedRamMiB)} RAM` : "",
          measured ? `измерено до ${gib(measured.peakVramMiB)} видеопамяти и ${gib(measured.peakRamMiB)} RAM, замеров ${measured.samples}` : runtime.demand === "none" ? "" : "замеров ещё нет"].filter(Boolean).join(", "),
        invoke: "local_runtime_status / local_runtime_admission; тяжёлую работу — через agent_resource_acquire"
      };
    });
  }

  private async agentApps(): Promise<CatalogEntry[]> {
    return (await this.deps.agents().catch(() => [])).map(app => ({
      id: `agent:${app.id}`, kind: "agent" as const, title: app.title, summary: app.summary,
      status: { registered: true, discovered: app.running === null ? null : true, available: app.running, verified: null, checkedAt: new Date().toISOString(), source: app.state ? `статус приложения: ${app.state}` : "реестр Мастерской" },
      permitted: true, cost: "none" as const, place: "local" as const, installed: app.installed ?? (app.running ? true : null), resources: "память и процессор этого компьютера; видеокарту берут его инструменты через общий диспетчер", invoke: app.invoke
    }));
  }
}
