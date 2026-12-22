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

/** Reasons no catalog change fixes: the task's own policy forbids the executor, or the executor never does this kind of work. */
export const NOT_PERMITTED_REASON = "не разрешён политикой агента или поручения";
export const WRONG_KIND_REASON = "не выполняет задачи типа";

export type RouteCandidate = { executorId: string; label: string; suitable: boolean; reasons: string[]; tier: ExecutorTier; installed: boolean; authenticated: boolean | null; available?: boolean; availabilityReason?: string; model?: string; runtimeId?: string };

export type RoutingInput = { spec: TaskSpec; policy: AgentPolicy; adapters: ExecutorAdapter[]; probes: Map<string, ExecutorProbe>; preference?: "local" | "subscription"; availability?: (id: string, tier: ExecutorTier) => { usable: boolean; reason?: string };
  /** D-17 rung of the task's current approach; a paid executor fits only on council/top. */
  rung?: LadderRung;
  /** D-23: an earlier attempt of this task by an executor below "high" was not accepted — the next one must be strong. */
  escalate?: boolean;
  /** D-25: executors below "high" whose attempt of this task was not accepted (they caused `escalate`). */
  refusedWeak?: string[];
  /** What each executor has proved on this kind of work (executor-performance.ts); moves places only inside one cost tier. */
  measured?: (executorId: string, kind: ReturnType<typeof inferTaskKind>) => { accepted: number; judged: number } | undefined };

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
 * Order of cost tiers among equally suitable and available executors. D-23 (owner, 24.11.2026: «Легкие задачи должны
 * делатся простыми моделями. Умные — только если без них совсем никак»): the simplest that can do it first, at any
 * hour — local, free cloud, the subscriptions, paid (D-17) last. The preference is kept for callers; it no longer
 * puts the subscriptions first by day.
 */
export function tierOrder(preference: "local" | "subscription" = "local"): ExecutorTier[] {
  // "subscription" is asked only while the local executor waits for GPU/RAM: then it goes last, the free cloud first.
  return preference === "local" ? ["local", "free", "subscription", "paid"] : ["free", "subscription", "local", "paid"];
}
const SUITABLE_NOTE: Record<ExecutorTier, string> = { local: "подходит, локально и бесплатно", subscription: "подходит, по подписке без доплат",
  free: "подходит, бесплатная облачная модель", paid: "подходит, платный API в недельном лимите провайдера (D-17)" };

/** D-23: the simplest executor first at any hour; the owner's computer mode still closes heavy local work by itself. */
export function routingPreference(_schedule: ScheduleRule[], _preferLocalInFreeSchedule: boolean, _now = new Date()): "local" | "subscription" {
  return "local";
}

export function inferTaskKind(spec: TaskSpec): NonNullable<NonNullable<TaskSpec["requirements"]>["kind"]> {
  if (spec.requirements?.kind) return spec.requirements.kind;
  if (spec.checks?.some(check => check.type === "command") || spec.workspace && spec.permissions?.fileWrite !== false) return "code_edit";
  if (/\b(review|audit)\b|ревью|проверь код/i.test(spec.goal)) return "code_review";
  if (spec.workspace) return "analysis";
  return "text";
}

/** Fewer judged results than this say nothing about an executor. */
export const MEASURED_MINIMUM = 8;

const qualityRank = { basic: 0, normal: 1, high: 2 } as const;

export function rankExecutors(input: RoutingInput): RouteCandidate[] {
  const kind = inferTaskKind(input.spec);

  const context = input.spec.requirements?.contextTokens ?? estimateTokens(input.spec);
  const needsEdits = kind === "code_edit" && input.spec.permissions?.fileWrite !== false;
  const permitted = input.adapters.filter(adapter => executorPermitted(input.policy, adapter)).map(adapter => adapter.id);
  const allowed = new Set(input.spec.allowedExecutors?.length ? input.spec.allowedExecutors.filter(id => permitted.includes(id)) : permitted);
  const preferred = input.spec.executor && input.spec.executor !== "auto" ? input.spec.executor : undefined;
  // D-23: "normal" unless the submitter asks for more; strong after an unaccepted weaker attempt or on rungs 2–4 — but
  // only where a strong executor for this kind is allowed at all, or the task would wait for one forever.
  const asked = input.spec.requirements?.quality ?? "normal";
  const strongAllowed = input.adapters.some(adapter => allowed.has(adapter.id) && adapter.profile.quality === "high" && adapter.profile.kinds.includes(kind));
  const quality = (input.escalate || (input.rung && input.rung !== "tool")) && strongAllowed ? "high" : asked;

  const candidates = input.adapters.map(adapter => {
    const probe = input.probes.get(adapter.id);
    const reasons: string[] = [];
    let suitable = true;
    if (!allowed.has(adapter.id)) { suitable = false; reasons.push(NOT_PERMITTED_REASON); }
    if (adapter.profile.explicitOnly && preferred !== adapter.id && !(adapter.profile.automaticAfterVerification && probe?.workspaceVerified)) { suitable = false; reasons.push(adapter.profile.automaticAfterVerification ? "нужна принятая проверка реального чтения, правки и запуска тестов этой моделью" : `только по явному выбору (executor: "${adapter.id}")`); }
    if (!adapter.profile.kinds.includes(kind)) { suitable = false; reasons.push(`${WRONG_KIND_REASON} ${kind}`); }
    if (needsEdits && !adapter.profile.editsFiles) { suitable = false; reasons.push("не умеет менять файлы"); }
    // 18.11.2026: web research went to Jabberwock's local model, which has no web tool, and failed every time.
    if (input.spec.requirements?.web) {
      if (input.spec.permissions?.network !== true) { suitable = false; reasons.push("веб-поиск нужен, но сеть задаче не разрешена (permissions.network)"); }
      else if (!adapter.profile.web) { suitable = false; reasons.push("нет веб-поиска, а задаче он нужен"); }
    }
    if (input.spec.checks?.some(check => check.type !== "command") && !adapter.profile.editsFiles && input.spec.workspace) { suitable = false; reasons.push("проверки требуют файлов в рабочей папке"); }
    // 22.11.2026: a cloud tool loop or CLI coding agent refuses on its first line without a working folder
    // ("работает только в рабочей папке задачи"); the router must not hand it a text task that has none.
    if (adapter.profile.requiresWorkspace && !input.spec.workspace) { suitable = false; reasons.push("работает только в рабочей папке задачи (workspace), а у задачи её нет"); }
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

  // D-25 (owner, 28.11.2026: «Да, исправь»): D-23 made a refused weak attempt escalate straight to the subscriptions,
  // so Buzha's inbox tasks waited days for buzha_codex/buzha_claude after the local model's try while buzha_free stood
  // idle. The order of D-23 still holds one step at a time: while every strong executor is closed, a free cloud
  // executor that has not tried this task yet takes it; the strong review decides. Only for quality raised by escalation.
  if (input.escalate && quality === "high" && asked !== "high" && !candidates.some(candidate => candidate.suitable && candidate.available)) {
    const tried = new Set(input.refusedWeak ?? []);
    for (const candidate of candidates) {
      if (!candidate.onlyQualityShort || candidate.tier !== "free" || !candidate.available || tried.has(candidate.executorId)) continue;
      candidate.suitable = true;
      candidate.reasons = ["слабая попытка не принята, сильные исполнители закрыты: следующий по D-23 — бесплатный облачный, который ещё не пробовал (D-25); результат проверит сильный рецензент"];
    }
  }

  // The owner's order of tiers (D-23), his pin and D-22 stand. Inside one tier the declared order yields to evidence: an
  // executor whose results on this kind of work are mostly refused goes after a neighbour whose results are accepted.
  const proven = (candidate: RouteCandidate) => { const seen = input.measured?.(candidate.executorId, kind); return seen && seen.judged >= MEASURED_MINIMUM ? { ...seen, rate: seen.accepted / seen.judged } : undefined; };
  const behind = new Set(candidates.filter(candidate => {
    const own = candidate.suitable && candidate.executorId !== preferred ? proven(candidate) : undefined;
    if (!own || own.rate >= 0.25) return false;
    const better = candidates.find(other => other !== candidate && other.suitable && other.tier === candidate.tier && (proven(other)?.rate ?? 0) >= 0.5);
    if (better) candidate.reasons.push(`по приёмке такой работы: принято ${own.accepted} из ${own.judged}, поэтому после ${better.label}`);
    return Boolean(better);
  }).map(candidate => candidate.executorId));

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
      || Number(behind.has(a.executorId)) - Number(behind.has(b.executorId))
      || a.order - b.order)
    .map(({ order: _order, onlyQualityShort: _short, lastResort: _last, ...candidate }) => candidate);
}

/** Rough size of the task text; agents pass requirements.contextTokens for large inputs. */
export function estimateTokens(spec: TaskSpec): number {
  const text = [spec.goal, ...(spec.acceptance ?? []), ...(spec.constraints ?? []), ...(spec.inputs ?? [])].join("\n");
  return Math.ceil(text.length / 3);
}
