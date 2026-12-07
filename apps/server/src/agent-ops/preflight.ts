import type { CatalogEntry } from "./catalog";
import { tokens } from "./knowledge";
import type { RouteCandidate } from "./router";
import { normalizeSpec } from "./tasks";
import type { AgentIdentity, AgentPolicy, TaskKind, TaskSpec } from "./types";

/**
 * workshop_preflight: the one check ChatGPT and Claude run BEFORE a request that touches the Workshop.
 * It reads the sources that already exist — the live capability catalog, the shared knowledge base
 * (which carries the Workshop passport and the owner's decision registry) and the router — and answers
 * with what already exists, which decisions bind the request and which route it would take. It never
 * submits, never starts work and never imitates a check: when a source is unavailable the answer is
 * PREFLIGHT_UNAVAILABLE with no route, so autonomous execution cannot begin on a guess.
 *
 * No new registry and no second catalog: this module only composes the existing ones.
 */

export type PreflightMode = "route" | "autonomous";

/** The fields this module uses of WorkshopKnowledge hits; structurally identical to KnowledgeHit. */
export type PreflightKnowledgeHit = {
  source: "document" | "note";
  path?: string;
  heading: string;
  line?: number;
  authority: string;
  score: number;
  excerpt: string;
  noteId?: string;
};

export type PreflightDeps = {
  passportVersion: () => string | null;
  catalog: (identity: AgentIdentity) => Promise<CatalogEntry[]>;
  knowledge: (query: string) => Promise<PreflightKnowledgeHit[]>;
  route: (query: string, identity: AgentIdentity) => Promise<RouteCandidate[]>;
  now?: () => number;
};

export type PreflightMatch = {
  id: string;
  kind: CatalogEntry["kind"];
  title: string;
  summary: string;
  available: boolean | null;
  permitted: boolean;
  invoke: string;
  score: number;
};

export type PreflightCitation = { path?: string; heading: string; line?: number; authority: string; excerpt: string };

export type PreflightRoute = { executorId: string; label: string; suitable: boolean; available?: boolean; reasons: string[]; tier: RouteCandidate["tier"]; model?: string };

export type PreflightReport = {
  status: "ok";
  mode: PreflightMode;
  request: string;
  checkedAt: string;
  passportVersion: string;
  existing: PreflightMatch[];
  knowledge: PreflightCitation[];
  ownerDecisions: PreflightCitation[];
  route: PreflightRoute[];
  willSubmit: false;
  next: string;
};

export type PreflightUnavailable = {
  status: "PREFLIGHT_UNAVAILABLE";
  mode: PreflightMode;
  request: string;
  checkedAt: string;
  reason: string;
  willSubmit: false;
  next: string;
};

export type PreflightResult = PreflightReport | PreflightUnavailable;

/** Ranks catalog entries by how many request words they carry in the title (weight 3) and in the body (weight 1). */
export function rankCatalogMatches(entries: CatalogEntry[], request: string, limit = 8): PreflightMatch[] {
  const wanted = new Set(tokens(request));
  if (!wanted.size) return [];
  return entries
    .map(entry => {
      const title = new Set(tokens(entry.title));
      const body = new Set(tokens(`${entry.id} ${entry.summary} ${entry.invoke}`));
      let score = 0;
      for (const word of wanted) score += title.has(word) ? 3 : body.has(word) ? 1 : 0;
      return { entry, score };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
    .slice(0, limit)
    .map(({ entry, score }) => ({ id: entry.id, kind: entry.kind, title: entry.title, summary: entry.summary,
      available: entry.status.available, permitted: entry.permitted, invoke: entry.invoke, score }));
}

/** The task kind the router should assume for a request that arrives without a contract (the goal's own words). */
export function preflightTaskKind(request: string): TaskKind {
  if (/\b(review|audit)\b|ревью|проверь код|аудит/i.test(request)) return "code_review";
  if (/\bcode\b|\bscript\b|код|файл|тест|репозитор|ветк|commit|коммит|скрипт/i.test(request)) return "code_edit";
  return "text";
}

/**
 * Router glue for both the MCP tool and the HTTP route: probes are refreshed first so the preview is about
 * the computer as it is now, then the same normalizeSpec + previewRoute path agent_route_preview uses.
 */
export function routePreviewFor(tasks: {
  refreshExecutorProbes: (force?: boolean) => Promise<void>;
  previewRoute: (spec: TaskSpec, policy: AgentPolicy) => RouteCandidate[];
}) {
  return async (query: string, identity: AgentIdentity): Promise<RouteCandidate[]> => {
    await tasks.refreshExecutorProbes(false);
    return tasks.previewRoute(normalizeSpec({ goal: query, requirements: { kind: preflightTaskKind(query) } }), identity.policy);
  };
}

const reasonText = (error: unknown) => error instanceof Error ? error.message : String(error);
const cite = (hit: PreflightKnowledgeHit): PreflightCitation => ({ path: hit.path, heading: hit.heading, line: hit.line, authority: hit.authority, excerpt: hit.excerpt });

export async function runWorkshopPreflight(deps: PreflightDeps, identity: AgentIdentity, input: { request: string; mode?: PreflightMode }): Promise<PreflightResult> {
  const request = (input.request ?? "").trim().slice(0, 4000);
  const mode: PreflightMode = input.mode === "autonomous" ? "autonomous" : "route";
  const checkedAt = new Date(deps.now?.() ?? Date.now()).toISOString();
  const unavailable = (reason: string): PreflightUnavailable => ({ status: "PREFLIGHT_UNAVAILABLE", mode, request, checkedAt, reason,
    willSubmit: false, next: "Ничего не выполнять и не показывать выдуманный маршрут: проверка недоступна. Повторить workshop_preflight позже; при отключённом SnarkBridge автономное выполнение не начинается." });

  if (request.length < 3) return unavailable("Нет запроса для проверки.");

  let passportVersion: string | null;
  try { passportVersion = deps.passportVersion(); } catch { passportVersion = null; }
  if (!passportVersion) return unavailable("Паспорт Мастерской недоступен: docs/workshop-passport.json не читается.");

  let entries: CatalogEntry[];
  try { entries = await deps.catalog(identity); } catch (error) { return unavailable(`Каталог возможностей недоступен: ${reasonText(error)}`); }
  if (!entries.length) return unavailable("Каталог возможностей пуст: живой источник не ответил.");

  let hits: PreflightKnowledgeHit[];
  try { hits = await deps.knowledge(request); } catch (error) { return unavailable(`База знаний Мастерской недоступна: ${reasonText(error)}`); }

  let route: RouteCandidate[];
  try { route = await deps.route(request, identity); } catch (error) { return unavailable(`Маршрутизатор недоступен: ${reasonText(error)}`); }

  const decisions = hits.filter(hit => hit.source === "document" && hit.authority === "decision");
  const knowledge = hits.filter(hit => !(hit.source === "document" && hit.authority === "decision")).slice(0, 6);
  const best = route.find(candidate => candidate.suitable && candidate.available !== false);
  const next = mode === "route"
    ? best ? `Показать маршрут: ${best.label} (${best.executorId})${best.model ? `, модель ${best.model}` : ""}. Ничего не отправлено.` : "Маршрут не найден: подходящего исполнителя сейчас нет. Ничего не отправлено."
    : best ? `Автономное выполнение возможно только штатным agent_delegate_submit с executor=${best.executorId}; workshop_preflight ничего не отправлял.` : "Автономное выполнение не начинать: подходящего исполнителя нет.";

  return {
    status: "ok", mode, request, checkedAt, passportVersion,
    existing: rankCatalogMatches(entries, request),
    knowledge: knowledge.map(cite),
    ownerDecisions: decisions.map(cite),
    route: route.map(candidate => ({ executorId: candidate.executorId, label: candidate.label, suitable: candidate.suitable,
      available: candidate.available, reasons: candidate.reasons, tier: candidate.tier, model: candidate.model })),
    willSubmit: false, next
  };
}
