import { executorPermitted, type ExecutorAdapter, type ExecutorProbe } from "./executors";
import type { AgentPolicy, ExecutorTier, TaskSpec } from "./types";
import type { LadderRung } from "./ladder";
import { ownerClock, ruleMatches, validateScheduleRule, type ScheduleRule } from "./computer-mode";

/**
 * Chooses who should do a task, not whether it may start now (the dispatcher
 * decides that). Suitability is a hard filter: a free local model is never
 * chosen for work it cannot do, and an explicitly preferred executor that does
 * not fit is reported, not silently replaced.
 */

export type RouteCandidate = { executorId: string; label: string; suitable: boolean; reasons: string[]; tier: ExecutorTier; installed: boolean; authenticated: boolean | null; available?: boolean; availabilityReason?: string; model?: string; runtimeId?: string };

export type RoutingInput = { spec: TaskSpec; policy: AgentPolicy; adapters: ExecutorAdapter[]; probes: Map<string, ExecutorProbe>; preference?: "local" | "subscription"; availability?: (id: string, tier: ExecutorTier) => { usable: boolean; reason?: string };
  /** D-17 rung of the task's current approach; a paid executor fits only on council/top. */
  rung?: LadderRung };

export type ModelSelectionShadow = {
  taskKind: ReturnType<typeof inferTaskKind>;
  recommended: { executorId: string; model?: string; tier: ExecutorTier };
  actual: { executorId: string; model?: string; tier: ExecutorTier };
  matched: boolean;
  candidates: Array<{ executorId: string; model?: string; tier: ExecutorTier; suitable: boolean; available?: boolean }>;
};

/**
 * Produces an observation for the existing task event journal. It deliberately
 * has no influence on routing: the recommendation can later be joined to the
 * same task's Acceptor decision without a second task/model registry.
 */
export function modelSelectionShadow(spec: TaskSpec, candidates: RouteCandidate[], actual: RouteCandidate): ModelSelectionShadow {
  const recommended = candidates.find(candidate => candidate.suitable) ?? actual;
  return {
    taskKind: inferTaskKind(spec),
    recommended: { executorId: recommended.executorId, ...(recommended.model ? { model: recommended.model } : {}), tier: recommended.tier },
    actual: { executorId: actual.executorId, ...(actual.model ? { model: actual.model } : {}), tier: actual.tier },
    matched: recommended.executorId === actual.executorId && recommended.model === actual.model,
    candidates: candidates.map(candidate => ({ executorId: candidate.executorId, ...(candidate.model ? { model: candidate.model } : {}), tier: candidate.tier, suitable: candidate.suitable, available: candidate.available }))
  };
}

/**
 * Order of cost tiers among equally suitable and available executors (design api-executors §2.3): an open subscription
 * first, then a free cloud executor (stronger than the local 8B model), local, and paid last; in the owner's free
 * schedule local stays first.
 */
export function tierOrder(preference: "local" | "subscription"): ExecutorTier[] {
  return preference === "local" ? ["local", "subscription", "free", "paid"] : ["subscription", "free", "local", "paid"];
}
const SUITABLE_NOTE: Record<ExecutorTier, string> = { local: "подходит, локально и бесплатно", subscription: "подходит, по подписке без доплат",
  free: "подходит, бесплатная облачная модель", paid: "подходит, платный API в недельном лимите провайдера (D-17)" };

export function routingPreference(schedule: ScheduleRule[], preferLocalInFreeSchedule: boolean, now = new Date()): "local" | "subscription" {
  return preferLocalInFreeSchedule && schedule.some(rule => rule.mode === "free" && !validateScheduleRule(rule) && ruleMatches(rule, ownerClock(now))) ? "local" : "subscription";
}

export function inferTaskKind(spec: TaskSpec): NonNullable<NonNullable<TaskSpec["requirements"]>["kind"]> {
  if (spec.requirements?.kind) return spec.requirements.kind;
  if (spec.checks?.some(check => check.type === "command") || spec.workspace && spec.permissions?.fileWrite !== false) return "code_edit";
  if (/\b(review|audit)\b|ревью|проверь код/i.test(spec.goal)) return "code_review";
  if (spec.workspace) return "analysis";
  return "text";
}

const qualityRank = { basic: 0, normal: 1, high: 2 } as const;

export function rankExecutors(input: RoutingInput): RouteCandidate[] {
  const kind = inferTaskKind(input.spec);
  const quality = input.spec.requirements?.quality ?? (kind === "code_edit" || kind === "code_review" ? "high" : "normal");
  const context = input.spec.requirements?.contextTokens ?? estimateTokens(input.spec);
  const needsEdits = kind === "code_edit" && input.spec.permissions?.fileWrite !== false;
  const permitted = input.adapters.filter(adapter => executorPermitted(input.policy, adapter)).map(adapter => adapter.id);
  const allowed = new Set(input.spec.allowedExecutors?.length ? input.spec.allowedExecutors.filter(id => permitted.includes(id)) : permitted);
  const preferred = input.spec.executor && input.spec.executor !== "auto" ? input.spec.executor : undefined;

  const candidates = input.adapters.map(adapter => {
    const probe = input.probes.get(adapter.id);
    const reasons: string[] = [];
    let suitable = true;
    if (!allowed.has(adapter.id)) { suitable = false; reasons.push("не разрешён политикой агента или поручения"); }
    if (adapter.profile.explicitOnly && preferred !== adapter.id && !(adapter.profile.automaticAfterVerification && probe?.workspaceVerified)) { suitable = false; reasons.push(adapter.profile.automaticAfterVerification ? "нужна принятая проверка реального чтения, правки и запуска тестов этой моделью" : `только по явному выбору (executor: "${adapter.id}")`); }
    if (!adapter.profile.kinds.includes(kind)) { suitable = false; reasons.push(`не выполняет задачи типа ${kind}`); }
    if (needsEdits && !adapter.profile.editsFiles) { suitable = false; reasons.push("не умеет менять файлы"); }
    // 18.11.2026: web research went to Jabberwock's local model, which has no web tool, and failed every time.
    if (input.spec.requirements?.web) {
      if (input.spec.permissions?.network !== true) { suitable = false; reasons.push("веб-поиск нужен, но сеть задаче не разрешена (permissions.network)"); }
      else if (!adapter.profile.web) { suitable = false; reasons.push("нет веб-поиска, а задаче он нужен"); }
    }
    if (input.spec.checks?.some(check => check.type !== "command") && !adapter.profile.editsFiles && input.spec.workspace) { suitable = false; reasons.push("проверки требуют файлов в рабочей папке"); }
    const maxContext = Math.min(adapter.profile.maxContextTokens, probe?.maxContextTokens ?? adapter.profile.maxContextTokens);
    const needed = context + (adapter.profile.promptOverheadTokens ?? 0);
    if (needed > maxContext) { suitable = false; reasons.push(`контекст ~${needed} токенов больше ${maxContext}`); }
    const onlyQualityShort = suitable && qualityRank[quality] - qualityRank[adapter.profile.quality] === 1;
    if (qualityRank[quality] > qualityRank[adapter.profile.quality]) { suitable = false; reasons.push(`качество ${adapter.profile.quality} ниже требуемого ${quality}`); }
    if (suitable) reasons.push(SUITABLE_NOTE[adapter.profile.costTier]);
    const availability = input.availability?.(adapter.id, adapter.profile.costTier);
    return { executorId: adapter.id, label: adapter.label, suitable, reasons, tier: adapter.profile.costTier, order: adapter.profile.order, onlyQualityShort, lastResort: adapter.profile.lastResort === true, available: Boolean(probe?.installed && probe.authenticated !== false && availability?.usable !== false), availabilityReason: availability?.reason ?? (probe?.installed ? probe.detail : "не обнаружен"), model: probe?.model, runtimeId: probe?.runtimeId,
      installed: probe?.installed ?? false, authenticated: probe?.authenticated ?? null };
  });

  // D-17: paid API only on rungs 3–4 and only while no subscription can take the task. Price and the weekly limit are
  // checked by the paid executor before each call (provider-spend).
  const subscriptionOpen = candidates.some(candidate => candidate.suitable && candidate.tier === "subscription" && candidate.available);
  for (const candidate of candidates) {
    if (candidate.tier !== "paid" || !candidate.suitable) continue;
    const why = input.rung !== "council" && input.rung !== "top" ? "платный API только на ступенях 3–4 лестницы (D-17)"
      : subscriptionOpen ? "платный API не нужен: доступна подписка" : undefined;
    if (why) { candidate.suitable = false; candidate.reasons = [why]; }
  }

  // D-21 (owner, 20.11.2026): goal steps waited days for the Codex/Claude reserves while OpenCode's free DeepSeek stood
  // idle at quality "normal". With the task's consent, while no executor of the required quality is suitable and free,
  // a free cloud executor one rank below takes it; the strong review still decides. Local models are not in this rung.
  if (input.spec.requirements?.qualityFallback === "free_cloud" && !candidates.some(candidate => candidate.suitable && candidate.available)) {
    for (const candidate of candidates) {
      if (!candidate.onlyQualityShort || candidate.tier !== "free" || !candidate.available) continue;
      candidate.suitable = true;
      candidate.reasons = [`качество ниже требуемого, но исполнители нужного качества закрыты: бесплатный облачный исполнитель по D-21, результат проверит сильный рецензент`];
    }
  }

  const order = tierOrder(input.preference ?? "local");
  // A preferred executor closed by the quota ledger does not outrank an available one (20.11.2026: Buzha's steps prefer
  // buzha_codex, and the preview put the closed subscription above buzha_free). The queue skips closed ones anyway.
  const preferredFirst = (candidate: RouteCandidate) => candidate.executorId === preferred && !(input.availability && !candidate.available);
  return candidates
    .sort((a, b) => Number(b.suitable) - Number(a.suitable)
      || Number(preferredFirst(b)) - Number(preferredFirst(a))
      || (input.availability ? Number(b.available) - Number(a.available) : 0)
      // D-22 (owner, 20.11.2026): «OpenRouter считаем ненадежным и используем только когда совсем нет ничего».
      || Number(a.lastResort) - Number(b.lastResort)
      || order.indexOf(a.tier) - order.indexOf(b.tier)
      || Number(b.installed && b.authenticated !== false) - Number(a.installed && a.authenticated !== false)
      || a.order - b.order)
    .map(({ order: _order, onlyQualityShort: _short, lastResort: _last, ...candidate }) => candidate);
}

/** Rough size of the task text; agents pass requirements.contextTokens for large inputs. */
export function estimateTokens(spec: TaskSpec): number {
  const text = [spec.goal, ...(spec.acceptance ?? []), ...(spec.constraints ?? []), ...(spec.inputs ?? [])].join("\n");
  return Math.ceil(text.length / 3);
}
