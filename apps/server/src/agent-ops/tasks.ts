import { formatFiles } from "./result-format";
import { loadOf, type ActivitySample } from "./activity";
import { awaitsIntegration, taskNotice, taskView } from "./task-view";
import { onlyLiveLeft } from "./live-probes";
import { askedProof, expectedProof, longFileProof, planProof, prepareEnvironment, PROOF_OBSTACLE_LABELS, resultMark, type Preparation, type ProofObstacleCode } from "./proof-plan";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { agentBrief, workspaceAllowed, type AgentRegistry } from "./agents";
import { deadlineLeftMs } from "./time-budget";
import { contractFor, evidenceFor, machineVerdicts, makeReview, matchingWait, mergeModelVerdicts } from "./acceptor";
import { proofFingerprint, proofSnapshot, validForemanProbe } from "./foreman";
import { goldfishCheckProblem, modelFamily } from "./goldfish";
import type { AcceptanceReviewer } from "./acceptor-reviewer";
import { opsContext } from "./context";
import type { ExecutorAdapter, ExecutorOutcome, ExecutorProbe } from "./executors";
import { CHATGPT_BROWSER_KEY_PREFIX, isChatgptBrowserTask, isLegacyChatgptBrowserTask } from "./chatgpt-shift";
import { FREEHAND_ID, freehandPermissionProblem } from "./freehand-executor";
import { lockKeysOverlap, normalizeLockKey, workspaceLockKey, type LockManager, type LockRecord } from "./locks";
import { BUZHA_BROWSER_LOCK } from "../buzha/channel-tools";
import type { QuotaLedger } from "./quota-ledger";
import type { Lease, ResourceDispatcher } from "./resources";
import { inferTaskKind, NOT_PERMITTED_REASON, rankExecutors, WRONG_KIND_REASON, type RouteCandidate } from "./router";
import { escalationAdvice, measuredAcceptance, shadowRoutingRecommendation, summarizeExecutorPerformance, waitsForQuota, type MeasuredAcceptance } from "./executor-performance";
import { DEFAULT_MAX_STRATEGIES, LADDER, RUNG_LABEL, ladderRung } from "./ladder";
import { attemptLimit, simplePolicy, strategyLimit } from "./simple-policy";
import type { AgentOpsStore } from "./store";
import {
  TERMINAL_STATES, WAITING_STATES,
  OWNER_REASONS,
  type AgentIdentity, type AgentTask, type Attempt, type ComputerMode, type HandoffDispatch, type EffectRecord, type FailureClass, type OwnerReason, type TaskEvent, type TaskSpec, type TaskState
} from "./types";
import { failureText } from "./failure-text";
import { isOldTest, OLD_TEST_MS } from "./executor-performance";
import { changedPaths, createWorktree, gitTopLevel, killProcessTree, processAlive, processImage, runCheck, snapshotWorkspace } from "./workspace";
import { beginModelSelectionShadow, observeModelSelectionReview } from "./model-selection-shadow";
import { activeDispatch, buildContinuationPrompt, buildHandoffPrompt, currentHandoffPrompt, handoffCardView, handoffStatus, HANDOFF_PROMPT_MAX, HANDOFF_VERSIONS_MAX, HandoffSpecError, validateHandoffSpec } from "./handoff";
import { namedExecutor, type NamedExecutor } from "./owner-executor-choice";

/**
 * Keys of Buzha's write-ahead effects: browser actions (tool:), her SMS reply and her Gmail reply. Until 11.11.2026
 * only "tool:" was accepted, so sms_reply and mail_reply were refused before sending — every time.
 */
export const BUZHA_EFFECT_KEY = /^(tool|smsreply|gmail:reply|gmail:outreach):[\w-]{1,64}$/;
export type LockReport = LockRecord & { owner?: { title: string; state: TaskState }; executor: ReturnType<AgentTaskService["executorState"]>; waiting: Array<{ id: string; title: string }>; recovery: string };

function lockKeysNeeded(task: AgentTask): string[] {
  return [...(task.workdir ? [workspaceLockKey(task.workdir)] : []), ...(task.agentId === "app:buzha" && task.spec.actor === "buzha" ? [BUZHA_BROWSER_LOCK] : [])].map(normalizeLockKey);
}

const FILE_EDIT = /^\[(?:codex file_change|(?:claude|qoder) (?:Edit|MultiEdit|Write)|opencode (?:edit|write))\](?!.*\berror\b)/;
/** Any line, tool or model call is a sign of life, not progress. File edits are counted apart: they are visible work inside a live session. */
export function noteSignal(attempt: Attempt, line: string, at: string): void {
  const last = attempt.lastSignal, edited = FILE_EDIT.test(line);
  attempt.lastSignal = { at, text: line.replace(/^\[([^\]]+)\][\s\S]*$/, "$1").replace(/\s+/g, " ").slice(0, 80), steps: (last?.steps ?? 0) + 1,
    ...(edited || last?.edits ? { edits: (last?.edits ?? 0) + (edited ? 1 : 0), editedAt: edited ? at : last?.editedAt } : {}) };
}

/**
 * A wall: the same tool refused with the same text in each of the last `limit` attempts and did not succeed during
 * that refusal streak. On 11.11.2026 sms_reply returned one refusal nine times while the task went through three
 * approaches and eleven subscription runs. An earlier success does not hide a resource that disappeared mid-task;
 * a success during the current streak still means the tool is reachable, and one refusal is not a pattern.
 */
export function toolWall(attempts: Attempt[], limit = 2): { tool: string; error: string; attempts: number; workedEarlier: boolean } | undefined {
  const refusals = (attempt: Attempt) => new Map((attempt.toolCalls ?? []).filter(call => !call.ok).map(call => {
    const raw = call.result && typeof call.result === "object" ? (call.result as { error?: unknown }).error : call.result;
    const error = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    return [`${call.tool}|${failureText(error)}`, { tool: call.tool, error }] as const;
  }));
  const withCalls = attempts.filter(attempt => attempt.toolCalls?.length);
  const recent = withCalls.slice(-Math.max(2, limit));
  if (recent.length < Math.max(2, limit)) return undefined;
  const earlier = withCalls.slice(0, withCalls.length - recent.length);
  const [first, ...rest] = recent.map(refusals);
  for (const [key, value] of first!) {
    const workedDuringStreak = recent.some(attempt => attempt.toolCalls?.some(call => call.ok && call.tool === value.tool));
    if (value.error && !workedDuringStreak && rest.every(map => map.has(key))) {
      const workedEarlier = earlier.some(attempt => attempt.toolCalls?.some(call => call.ok && call.tool === value.tool));
      return { ...value, attempts: recent.length, workedEarlier };
    }
  }
  return undefined;
}
const OWNER_REASON_LABEL: Record<OwnerReason, string> = {
  needs_money: "Нужны деньги или квота сверх бюджета",
  owner_decision: "Решение владельца",
  external_barrier: "Внешний барьер (вход, CAPTCHA, 2FA, согласие)",
  unobtainable_info: "Нужны сведения, которых не добыть"
};
/** How long a task without any usable executor waits before the catalog is checked again. */
const EXECUTOR_RECHECK_MS = 30 * 60_000;
const REVIEW_RECHECK_MAX_MS = 5 * 60_000;
/** D-28 clarification: how often a saved «В очередь» authorization re-checks the real obstacle, and when a lasting one becomes the owner's decision. */
const QUEUE_RECHECK_MS = 30_000;
const QUEUE_ESCALATION_MS = 2 * 60 * 60_000;
/** Same cap as normalizeSpec's budget.subscriptionRuns. */
const SUBSCRIPTION_RUNS_MAX = 24;

/**
 * Technical failures (crash, network, timeout) in a row at the end of the attempts. 13.11.2026: the ladder design had
 * eight productive Goldfish rework rounds behind it, and one silent Claude Code exit closed it as failed because the
 * retry limit counted every attempt. D-03/D-14: the limit is on repeating a useless way, not on work towards the goal.
 */
export function consecutiveTechnicalFailures(attempts: Array<{ outcome?: string; failureClass?: string }>): number {
  let count = 0;
  for (let index = attempts.length - 1; index >= 0; index--) {
    const attempt = attempts[index]!;
    if (attempt.outcome !== "failed" || !["process", "network", "timeout"].includes(attempt.failureClass ?? "")) break;
    count += 1;
  }
  return count;
}

/** Who did it, as the journal shows it: the agent itself, and the owner's grant it acted under (D-24). */
/** How long a failed parent may still be resumed before its waiting children are cancelled as orphans. */
const ORPHAN_GRACE_MS = 24 * 3600_000;

export function actorOf(identity: AgentIdentity): string { return identity.grant ? `${identity.id} по доверенности ${identity.grant.id}` : identity.id; }

export class AgentOpsError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}, readonly status = 409) {
    super(message);
    this.name = "AgentOpsError";
  }
}

type RunningTask = { controller: AbortController; heartbeat?: NodeJS.Timeout; timeout?: NodeJS.Timeout; caller?: CallerRun };
type ManualPreparation = { prepareInputs?: (task: AgentTask, directory: string) => Promise<void> };
type SubmissionOptions = ManualPreparation & { inspectExisting?: boolean; scheduleJobId?: AgentTask["scheduleJobId"]; caller?: CallerRegistration };
type SubmissionReceipt = { task: AgentTask; deduplicated: boolean };
type CallerRegistration = { executor: string; label: string; timeoutMs: number; resourceOrigin: "owner" | "agent"; declaredEffectsOnly: boolean };
type CallerRun = { token: string; signal: AbortSignal; expiresAt: string; settle: (outcome: ExecutorOutcome) => Promise<void> };

export type TaskServiceDeps = {
  store: AgentOpsStore;
  registry: AgentRegistry;
  ledger: QuotaLedger;
  locks: LockManager;
  dispatcher: ResourceDispatcher;
  adapters: ExecutorAdapter[];
  mode: () => Promise<{ mode: ComputerMode; label: string }>;
  apiUrl: string;
  worktreeRoot: string;
  now?: () => number;
  tickMs?: number;
  /** Load saved records for the isolated preview without running recovery or queue checks. */
  automaticProcessing?: boolean;
  reviewer?: AcceptanceReviewer;
  /** Fresh read of a service the task was meant to change (the queue itself is read here). */
  serviceState?: (service: "tech_radar") => Promise<string>;
  /** D-33: free read-only facts of the running Workshop: live model lists, local runtimes. */
  liveState?: (probe: import("./live-probes").LiveProbe) => Promise<string>;
  prepareProof?: typeof prepareEnvironment;
  toolCheck?: (task: AgentTask, check: Extract<NonNullable<TaskSpec["checks"]>[number], { type: "tool" }>) => Promise<import("./types").CheckResult>;
  toolObservations?: (task: AgentTask) => Promise<import("./types").CheckResult>;
  /** Goldfish review: isolated reviewers from the same catalog, ledger and dispatcher (goldfish.ts). */
  goldfish?: import("./goldfish").GoldfishReviewService;
  /** Tests run without spawning a real `git`/checks. */
  workspace?: { snapshot?: typeof snapshotWorkspace; alive?: typeof processAlive };
  /** D-24: an act done under the owner's power of attorney (journal of the grant). */
  onGrantUse?: (grantId: string, action: string, target: string) => void;
  /** Called when a task stops on a question only the owner can answer. */
  onOwnerQuestion?: (task: AgentTask) => void;
  onOwnerWait?: (task: AgentTask) => void;
  /** A finished result, a needed decision or an exhausted recovery; once per episode. */
  onNotice?: (task: AgentTask, notice: { key: string; title: string; text: string }) => void;
  /** All of the owner's queued work has come to rest. */
  onQueueFinished?: (summary: { done: string[]; waiting: string[] }) => void;
  /** Best-effort, after independent acceptance (e.g. F: a lesson from the Acceptor's returns). */
  onAccepted?: (task: AgentTask) => void | Promise<void>;
  /** Short knowledge hints appended to a large-context executor's prompt; never instructions, never owner decisions. */
  knowledgeHints?: (task: AgentTask) => Promise<string | undefined>;
  /** D-17 rung 1: Workshop tools and specialists that match the task, named in the executor's prompt. */
  toolHints?: (task: AgentTask) => Promise<string | undefined>;
  /** D-17 rungs 3–4: advice from several model families, or from the strongest available model. */
  council?: { advise(task: AgentTask, why: string, mode: "council" | "top"): Promise<import("./ladder").CouncilAdvice> };
  preferredTier?: () => "local" | "subscription";
  prepareLocal?: (task: AgentTask) => Promise<{ id: string; state: TaskState } | undefined>;
  /** D-28 queue boundary: re-check the owner's exact live advanced executor/model choice before starting. */
  /** A usable model of the executor the owner named in words; throws with the reason when there is none. */
  chooseManualDispatch?: (named: NamedExecutor, preferredModel?: string) => Promise<{ executor: string; model: string; effort?: string }>;
  validateManualDispatch?: (request: { executor: string; model: string; effort?: string }) => Promise<string | undefined>;
  /** Startup observability; recovery remains one ordered operation. */
  onStartupStage?: (name: string, durationMs: number) => void;
};

const PROBE_TTL_MS = 60_000;
const SUSPECT_WORKSPACE_RECHECK_MS = 60_000;
/** Strong (subscription) reviews a task may still get after its chain's step ceiling is reached. */
const REVIEW_RESERVE = 3;
const DEFAULT_WALL_MINUTES = 30;
/** D-28: the Acceptor's own time for judging one manual dispatch (the task's old budget does not limit the owner's order). */
const MANUAL_REVIEW_MS = 30 * 60_000;
const READY_REASON = "Готова к передаче: выберите продвинутого исполнителя, модель и нажмите «Отправить исполнителю».";
/** D-28: what the owner chose in the dispatch form; validated against the live model list before it reaches here. */
export type DispatchRequest = { executor: string; model: string; effort?: string; requestKey: string; mode?: "now" | "queue"; prompt?: string; workspace?: string; isolation?: "shared" | "worktree";
  permissions?: { shell?: "none" | "tests" | "workspace"; network?: boolean }; timeoutMinutes?: number };
const AGING_POINTS_PER_MINUTE = 2;
const STARVATION_MINUTES = 10;

/** Criteria that arrived without checks. The Acceptor plans their proof itself after the result exists (proof-plan.ts). */
export function unplannedCriteria(task: AgentTask) {
  if (task.callerExecution || task.spec.foreman) return [];
  return (task.contract ?? contractFor(task.spec)).criteria.filter(c => c.required !== false && c.review === "model" && !c.checkIndexes?.length);
}
/** Removes the Acceptor's previous plan; the submitter's own checks and criteria stay as they were. */
function dropProofPlan(task: AgentTask): void {
  const plan = task.proof;
  if (!plan) return;
  if (plan.criteria.length || plan.extended) {
    task.spec.checks = (task.spec.checks ?? []).slice(0, plan.from);
    for (const criterion of [...task.contract!.criteria, ...(task.spec.criteria ?? [])]) if (plan.extended?.[criterion.id]) criterion.checkIndexes = [...plan.extended[criterion.id]!];
    for (const criterion of [...task.contract!.criteria, ...(task.spec.criteria ?? [])]) if (plan.criteria.includes(criterion.id)) criterion.checkIndexes = [];
  }
  task.proof = undefined;
}
const MAX_PREPARE_ATTEMPTS = 2;
const HINT_WAIT_MS = 20_000;
/** Something useful but not necessary: a source that hangs must not hold the work (23.12.2026, a dispatch stood for half an hour). */
function within<T>(work: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([Promise.resolve(work), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`нет ответа за ${ms / 1000} с`)), ms); timer.unref?.(); })]).finally(() => clearTimeout(timer));
}
/** D-31: real tries on one choice of the owner, his own press included. A closed quota, a lost network or a restart is not a try. */
const MANUAL_TRIES = 6;
const MANUAL_DISPATCHES = 20;
/** A task stopped by a restart or by the older rule is taken up again while the owner's choice is this fresh. */
const MANUAL_PICKUP_MS = 72 * 3600_000;
// A login that ran out in the night usually renews itself; the queue waits for it, and only a second refusal calls the owner.
const NOT_A_TRY = new Set<FailureClass>(["quota_exhausted", "rate_limited", "network", "auth"]);
export class AgentTaskService {
  private decisionWrites = new Map<string, Promise<AgentTask>>();
  private pendingSubmissions = new Map<string, Promise<SubmissionReceipt>>();
  // Reserve the fingerprint and budgets during the first write. Only durable tasks
  // belong in the map used by readers, scheduling and verification.
  private initialWrites = new Set<AgentTask>();
  private tasks = new Map<string, AgentTask>();
  private running = new Map<string, RunningTask>();
  private watching = new Set<string>();
  /** D-28: running manual attempts the owner asked to stop (the task itself stays and can be sent again). */
  private stopRequested = new Set<string>();
  private verifying = new Map<string, AbortController>();
  private probes = new Map<string, ExecutorProbe>();
  private probedAt = 0;
  private nextSuspectWorkspaceCheck = 0;
  private ticking?: Promise<void>;
  private again = false;
  private timer?: NodeJS.Timeout;
  private lastMode?: ComputerMode;
  private closed = false;
  private auditing?: Promise<void>;

  private goals?: { assertCanAttach(goalId: string, identity: AgentIdentity): void; closedState?(goalId: string): string | undefined; ownerGoal?(goalId: string): boolean };

  constructor(private readonly deps: TaskServiceDeps) {}

  setManualDispatchChooser(chooser: NonNullable<TaskServiceDeps["chooseManualDispatch"]>): void {
    this.deps.chooseManualDispatch = chooser;
  }

  setManualDispatchValidator(validator: NonNullable<TaskServiceDeps["validateManualDispatch"]>): void {
    this.deps.validateManualDispatch = validator;
  }

  /** D1: the goal layer checks that a stage may join its goal. */
  attachGoals(goals: { assertCanAttach(goalId: string, identity: AgentIdentity): void; closedState?(goalId: string): string | undefined; ownerGoal?(goalId: string): boolean }): void { this.goals = goals; }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private iso(): string { return new Date(this.now()).toISOString(); }
  private adapter(id: string | undefined): ExecutorAdapter | undefined { return this.deps.adapters.find(adapter => adapter.id === id); }
  /** An alternative is real only when it is installed, authenticated and allowed to run now. */
  private hasUsableAlternativeExecutor(task: AgentTask, currentId?: string): boolean {
    return this.rank(task).some(candidate => candidate.suitable && candidate.executorId !== currentId
      && candidate.installed && candidate.authenticated !== false
      && !task.excludedExecutors[candidate.executorId]
      && this.deps.ledger.availability(candidate.executorId, candidate.tier).usable);
  }
  private snapshot(dir: string | undefined) { return (this.deps.workspace?.snapshot ?? snapshotWorkspace)(dir); }
  private alive(pid: number | undefined, image?: string) { return (this.deps.workspace?.alive ?? processAlive)(pid, image); }

  private loadIssues = { directory: 0, invalid: 0, unreadable: 0 };

  startupIssues() {
    return Object.values(this.loadIssues).some(Boolean) ? { ...this.loadIssues } : undefined;
  }

  async init(): Promise<void> {
    this.loadIssues = { directory: 0, invalid: 0, unreadable: 0 };
    const loaded = await this.deps.store.loadTasks(kind => this.loadIssues[kind]++);
    for (const task of loaded) { task.contract ??= contractFor(task.spec); task.effects ??= (task.spec.effects ?? []).map(effect => ({ ...effect, state: "pending" })); this.tasks.set(task.id, task); }
    if (this.deps.automaticProcessing === false) return;
    const started = performance.now();
    try { await this.reconcileAfterRestart(); }
    finally { this.deps.onStartupStage?.("reconcileAfterRestart", Math.round((performance.now() - started) * 100) / 100); }
    // Migrate CLI authentication outages mistakenly parked as owner questions by older versions.
    for (const task of this.tasks.values()) {
      if (isLegacyChatgptBrowserTask(task) && WAITING_STATES.has(task.state)) {
        await this.setState(task, "paused", "Браузерное поручение закреплено за исходным чатом. Для выдачи билета повторите browser_task_open с прежним ключом.", "caller_waits_for_reconnect");
        continue;
      }
      const root = this.tasks.get(task.chain.rootTaskId) ?? task;
      if (task.state === "blocked" && root.agentId !== "owner" && task.ownerReason === "owner_decision"
        && /Бюджет подписочных модельных шагов задачи исчерпан|Достигнут потолок подписочных запусков/.test(task.reason ?? "")) {
        // Legacy tasks were escalated despite a technical per-task/chain allocation. Do not
        // replay already exhausted attempts or spend more quota merely to clear an owner card.
        task.ownerReason = undefined;
        await this.giveUp(task, "Технический бюджет подписочных шагов исчерпан; владельцу решение не требуется. Родительская задача может продолжить другим разрешённым способом.");
      }
      if (task.state === "blocked" && task.ownerReason === "external_barrier" && /Нужен вход по подписке, других исполнителей нет/.test(task.reason ?? "")) {
        task.ownerReason = undefined;
        await this.waitForExecutor(task, "CLI требует авторизации; повторно проверяю исполнителей без обращения к владельцу.");
      }
    }
    this.timer = setInterval(() => this.kick(), this.deps.tickMs ?? 2000);
    this.timer.unref?.();
    this.kick();
  }

  /** Executor processes are left alone on shutdown; the next start reconciles them instead of guessing. */
  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const run of this.running.values()) {
      clearInterval(run.heartbeat);
      clearTimeout(run.timeout);
      if (run.caller) run.controller.abort();
    }
    for (const controller of this.verifying.values()) controller.abort();
  }

  /** Waits for pending writes (tests, orderly shutdown). */
  async drain(): Promise<void> { await this.settle(); while (this.verifying.size) await new Promise(resolve => setTimeout(resolve, 10)); await this.deps.store.flush(); }

  get(id: string): AgentTask | undefined { return this.tasks.get(id); }

  submissionFor(identity: AgentIdentity, key: string) {
    return [...this.tasks.values()].find(task => task.spec.idempotencyKey === key && task.agentId === identity.id);
  }

  /** The id must originate in a verified task identity, not the supplied task spec. */
  resourceOriginForTask(id?: string): "owner" | "agent" {
    return id && this.tasks.get(id)?.resourceOrigin === "owner" ? "owner" : "agent";
  }

  async prioritizeOwnerOrder(id: string, identity: AgentIdentity): Promise<AgentTask> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Приоритет прямого поручения назначает только владелец.", {}, 403);
    const task = this.require(id);
    if (TERMINAL_STATES.has(task.state)) throw new AgentOpsError("TASK_FINISHED", "Поручение уже завершено.");
    if (task.resourceOrigin === "owner") return task;
    task.resourceOrigin = "owner";
    // Re-evaluate resource/window blockers rather than notifying the owner about
    // the background restriction just removed. Executor/provider cooldowns stay.
    if (task.state === "waiting_resources" || task.state === "waiting_window" || task.state === "queued") {
      task.nextAttemptAt = undefined;
      await this.setState(task, "queued", "Прямое поручение принято: перепроверяю возможность запуска.", "owner_priority");
    } else {
      await this.persist(task, "owner_priority", "Владелец назначил приоритет прямого поручения.");
    }
    this.kick();
    return task;
  }

  // ---------------------------------------------------------------- D-28: owner dispatch to advanced executors

  /** The owner card, the prompt (saved version or a generated draft), dispatch history and whether a dispatch may start. */
  handoffView(task: AgentTask) {
    const prompt = currentHandoffPrompt(task, () => buildHandoffPrompt(task, { describeCheck }));
    const queued = activeDispatch(task)?.state === "scheduled" ? activeDispatch(task) : undefined;
    const queuedTasks = queued ? [...this.tasks.values()].filter(item => activeDispatch(item)?.state === "scheduled")
      .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt)) : [];
    const queueReason = queued ? (task.pauseRequestedAt ? "Поставлена на паузу владельцем." : this.dispatchPrecheck(task, queued.executor, task.workdir, queued.model) ?? "Ждёт ресурсного допуска и безопасной границы запуска.") : undefined;
    return {
      view: taskView(task), integration: task.integration ?? null,
      status: handoffStatus(task), card: handoffCardView(task), manual: task.spec.dispatch === "manual",
      taskState: task.state, reason: task.reason, result: task.result ?? null,
      verification: task.reviews?.at(-1) ?? null,
      // The system plans the proof itself; its state is shown, and only a real decision is asked for.
      proof: { planned: task.proof?.labels.length ? task.proof.labels : expectedProof(task.spec), omitted: task.proof?.omitted ?? [], obstacle: task.proof?.obstacle ? { ...task.proof.obstacle, label: PROOF_OBSTACLE_LABELS[task.proof.obstacle.code] } : null, canRecheck: !this.recheckProblem(task) },
      prompt: { text: prompt.text, version: prompt.version?.n ?? null, generated: prompt.generated, versions: (task.handoff?.prompts ?? []).map(({ text, ...meta }) => ({ ...meta, chars: text.length })) },
      dispatches: task.handoff?.dispatches ?? [], active: activeDispatch(task) ?? null, promptCopiedAt: task.handoff?.promptCopiedAt ?? null,
      workspace: task.workdir ?? null, worktree: task.worktree ?? null, isolation: task.spec.isolation ?? "shared", permissions: task.spec.permissions ?? {},
      pauseRequestedAt: task.pauseRequestedAt ?? null, runWhen: task.spec.runWhen ?? null,
      dependencies: task.dependsOn ?? [],
      blocked: this.dispatchBlocker(task) ?? null,
      queue: queued ? { position: queuedTasks.findIndex(item => item.id === task.id) + 1, total: queuedTasks.length, priority: task.priority, reason: queueReason, safeNow: !queueReason || queueReason === "Ждёт ресурсного допуска и безопасной границы запуска." } : null
    };
  }

  private closedGoalReason(task: AgentTask): string | undefined {
    if (task.spec.goalId && this.goals?.closedState?.(task.spec.goalId)) {
      return "Цель закрыта. Для новой работы создай отдельное поручение.";
    }
  }

  private assertGoalOpen(task: AgentTask): void {
    const reason = this.closedGoalReason(task);
    if (reason) throw new AgentOpsError("GOAL_CLOSED", reason, {}, 409);
  }

  /** Owner acceptance is separate from the Acceptor's technical verification. */
  async ownerReview(id: string, identity: AgentIdentity, input: { reviewId: string; decision: "accept" | "rework"; note?: string }): Promise<AgentTask> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Личную приёмку выполняет только владелец.", {}, 403);
    const task = this.require(id);
    if (!input || !["accept", "rework"].includes(input.decision) || typeof input.reviewId !== "string") throw new AgentOpsError("BAD_REQUEST", "Нужны решение и идентификатор проверки.", {}, 400);
    const note = typeof input.note === "string" ? input.note.trim() : "";
    if (note.length > 6000 || input.decision === "rework" && !note) throw new AgentOpsError("BAD_REQUEST", "Для доработки нужны замечания (до 6000 символов).", {}, 400);
    const previous = task.ownerReviewHistory?.find(r => r.reviewId === input.reviewId);
    if (previous) {
      if (previous.decision !== input.decision || previous.note !== note) throw new AgentOpsError("REVIEW_CONFLICT", "Решение по этой версии уже записано.", {}, 409);
      await this.deps.store.saveTask(task); return task;
    }
    const review = task.reviews?.at(-1);
    if (task.state !== "verified" || review?.decision !== "accept" || review.id !== input.reviewId || task.cancelRequestedAt || this.running.has(id) || this.verifying.has(id) || this.watching.has(id)) throw new AgentOpsError("BAD_STATE", "Результат или версия проверки изменились. Обнови карточку.", {}, 409);
    if (input.decision === "accept") {
      (task.ownerReviewHistory ??= []).push({ reviewId: review.id, at: this.iso(), by: identity.id, decision: "accept", note });
      await this.persist(task, "owner_accepted", "Владелец лично принял проверенный результат.", { reviewId: review.id });
      return task;
    }
    this.assertGoalOpen(task);
    if (task.callerExecution || isLegacyChatgptBrowserTask(task)) throw new AgentOpsError("CALLER_TASK", "Интерактивное поручение закреплено за исходным клиентом; его нельзя повторно передать через очередь.", {}, 409);
    if (task.effects?.some(e => ["started", "unknown"].includes(e.state)) || task.spec.permissions?.network && !task.effects?.length && !provenNoExternalEffects(task)) throw new AgentOpsError("UNKNOWN_EFFECT", "Нельзя автоматически повторять задачу с непроверенным исходом внешних действий. Сначала нужна сверка.", {}, 409);
    const base = currentHandoffPrompt(task, () => buildHandoffPrompt(task, { describeCheck })).text;
    const feedback = "Замечания владельца к результату:\n" + note + "\nПродолжи существующую работу, не повторяй уже совершённые внешние действия. Проверь все исходные критерии и замечания.";
    const next = buildContinuationPrompt({ ...task, nextStep: feedback }, base);
    if (next.length > HANDOFF_PROMPT_MAX) throw new AgentOpsError("BAD_REQUEST", "Промпт продолжения слишком длинный.", {}, 400);
    // The transition and the review receipt are saved together. No automatic replay or budget reset.
    (task.ownerReviewHistory ??= []).push({ reviewId: review.id, at: this.iso(), by: identity.id, decision: "rework", note });
    this.pushPromptVersion(task, next, identity.id, "continuation");
    task.spec.dispatch = "manual"; task.resourceOrigin = "owner"; task.spec.onPartial = "continue";
    task.nextStep = feedback; task.finishedAt = undefined; task.pauseRequestedAt = undefined; task.nextAttemptAt = undefined; task.reviewPending = false;
    await this.setState(task, "paused", "На доработку по замечаниям владельца. Выбери исполнителя.", "owner_rework", { reviewId: review.id });
    return task;
  }

  /** Why a new dispatch of this task must not start now; undefined when it may. */
  dispatchBlocker(task: AgentTask): string | undefined {
    if (task.state === "cancelled" || task.cancelRequestedAt) return "Задача отменена; отменённую не возобновить — поставьте новую.";
    if (task.state === "verified") return "Задача уже выполнена и принята.";
    const closed = this.closedGoalReason(task);
    if (closed) return closed;
    if (task.callerExecution || isLegacyChatgptBrowserTask(task)) return "Поручение закреплено за исходным клиентом. Продолжить его можно только там с прежним ключом запроса.";
    if (this.running.has(task.id)) return "Задача сейчас выполняется; дождитесь окончания попытки или остановите её.";
    if (this.watching.has(task.id)) return "Процесс прошлой попытки ещё жив; повтор запрещён до его завершения.";
    if (this.verifying.has(task.id)) return "Приёмщик сейчас проверяет результат; дождитесь решения.";
    if (task.state === "unknown_outcome") return "Исход прошлой попытки неизвестен: сначала сверьте его («Продолжить с текущего состояния» или «Отметить ошибкой»).";
    if (activeDispatch(task)?.state === "scheduled") return "Уже в очереди. Для изменения выбора отзови отправку.";
    if (activeDispatch(task)) {
      if (task.state === "paused") return "Состояние задачи расходится с незавершённой передачей. Повтор запрещён до сверки исхода предыдущей попытки.";
      return "Задача уже отправлена исполнителю; дождитесь подтверждения или отзовите отправку.";
    }

    return undefined;
  }

  /** Saves a new prompt version (the owner's edit or a prepared continuation); identical text returns the latest version. */
  async saveHandoffPrompt(id: string, identity: AgentIdentity, text: string, source: "owner_edit" | "continuation" | "generated" = "owner_edit"): Promise<AgentTask> {
    const task = this.require(id); this.assertControl(task, identity);
    if (typeof text !== "string" || !text.trim() || text.length > HANDOFF_PROMPT_MAX) throw new AgentOpsError("BAD_REQUEST", `Промпт: непустой текст до ${HANDOFF_PROMPT_MAX} символов.`, {}, 400);
    this.pushPromptVersion(task, text, identity.id, source);
    await this.persist(task, "handoff_prompt", `Сохранена версия промпта ${task.handoff!.prompts.at(-1)!.n} (${source === "continuation" ? "продолжение" : source === "generated" ? "черновик системы" : "правка"}, ${identity.id}).`);
    return task;
  }

  /** D-28 §8: the prompt for continuing with another executor, from what this task really holds; saved as a version. */
  async prepareContinuation(id: string, identity: AgentIdentity): Promise<AgentTask> {
    const task = this.require(id); this.assertControl(task, identity);
    const base = currentHandoffPrompt(task, () => buildHandoffPrompt(task, { describeCheck })).text;
    return this.saveHandoffPrompt(id, identity, buildContinuationPrompt(task, base), "continuation");
  }

  /** «Промпт скопирован» is recorded apart from any executor receipt: copying is not a handoff. */
  async markPromptCopied(id: string, identity: AgentIdentity): Promise<AgentTask> {
    const task = this.require(id); this.assertControl(task, identity);
    task.handoff ??= { prompts: [], dispatches: [] };
    task.handoff.promptCopiedAt = this.iso();
    await this.persist(task, "handoff_prompt_copied", "Промпт скопирован владельцем (это не передача исполнителю).");
    return task;
  }

  private pushPromptVersion(task: AgentTask, text: string, by: string, source: "submitted" | "generated" | "owner_edit" | "continuation"): number {
    task.handoff ??= { prompts: [], dispatches: [] };
    const last = task.handoff.prompts.at(-1);
    if (last && last.text === text) return last.n;
    const n = (last?.n ?? 0) + 1;
    task.handoff.prompts.push({ n, text, at: this.iso(), by, source });
    const used = new Set(task.handoff.dispatches.map(item => item.promptVersion));
    while (task.handoff.prompts.length > HANDOFF_VERSIONS_MAX) {
      const index = task.handoff.prompts.findIndex(version => !used.has(version.n) && version.n !== n);
      if (index < 0) break;
      task.handoff.prompts.splice(index, 1);
    }
    return n;
  }

  /** Executor, login and quota as SnarkRoute sees them now; the same checks the start makes. */
  dispatchPrecheck(task: AgentTask, executorId: string, workdir = task.workdir, model?: string): string | undefined {
    const adapter = this.adapter(executorId);
    if (!adapter) return `Исполнителя ${executorId} нет в каталоге SnarkRoute.`;
    const probe = this.probes.get(adapter.id);
    if (!probe) return `${adapter.label}: подключение ещё не проверено; повторите через минуту.`;
    if (!probe.installed) return `${adapter.label} не подключён: ${probe.detail ?? "не обнаружен"}.`;
    if (probe.authenticated === false) return `${adapter.label}: требуется авторизация — ${probe.detail ?? "нет входа по подписке"}.`;
    const availability = this.deps.ledger.ownerAvailability(adapter.id, model);
    if (!availability.usable) return `${adapter.label}: ${availability.reason}`;
    if (workdir) {
      // Held keys are stored normalized; on Windows an unnormalized path differs only in case and matched nothing.
      const key = normalizeLockKey(workspaceLockKey(workdir));
      const held = this.deps.locks.list().find(lock => lock.ownerTaskId !== task.id && lockKeysOverlap(lock.key, key));
      if (held) return `Рабочая папка занята задачей ${held.ownerTaskId}: два исполнителя не меняют одни файлы одновременно.`;
    }
    return undefined;
  }

  /**
   * D-28: the owner presses «Отправить исполнителю». Idempotent by requestKey; refuses at once with the exact reason;
   * otherwise records the dispatch («Отправляется») and lets the queue start exactly one attempt of the chosen executor
   * with the chosen model. The model and effort were checked against the executor's live list by the caller.
   */
  async startDispatch(id: string, identity: AgentIdentity, request: DispatchRequest): Promise<{ task: AgentTask; dispatch: HandoffDispatch; deduplicated: boolean }> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Отправить задачу продвинутому исполнителю может только владелец; агенты готовят поручение.", {}, 403);
    if (!/^[A-Za-z0-9:_.-]{8,120}$/.test(request.requestKey ?? "")) throw new AgentOpsError("BAD_REQUEST", "Нужен requestKey (8–120 символов) для защиты от повторной отправки.", {}, 400);
    const task = this.require(id);
    task.handoff ??= { prompts: [], dispatches: [] };
    const previousDispatch = () => {
      const same = task.handoff!.dispatches.find(item => item.requestKey === request.requestKey);
      if (same) return same;
      const blocker = this.dispatchBlocker(task);
      if (blocker) throw new AgentOpsError("DISPATCH_BLOCKED", blocker, { status: handoffStatus(task) }, 409);
    };
    const same = previousDispatch();
    if (same) return { task, dispatch: same, deduplicated: true };
    let workdir = task.workdir;
    if (request.workspace !== undefined && request.workspace.trim() && resolve(request.workspace) !== task.workdir) {
      workdir = resolve(request.workspace);
      const roots = this.deps.registry.policyForAgent(identity.id).workspaceRoots;
      if (!workspaceAllowed(workdir, roots)) throw new AgentOpsError("WORKSPACE_NOT_ALLOWED", `Папка ${workdir} вне разрешённых рабочих корней.`, { roots }, 403);
      if (!(await stat(workdir).then(info => info.isDirectory(), () => false))) throw new AgentOpsError("WORKSPACE_MISSING", `Папки ${workdir} нет.`, {}, 400);
      // stat() yielded to cancellation and other clicks. From here to setState the
      // successful path must expose both the dispatch key and state without yielding.
      const recorded = previousDispatch();
      if (recorded) return { task, dispatch: recorded, deduplicated: true };
    }
    const permissionProblem = request.executor === FREEHAND_ID ? freehandPermissionProblem({ spec: { ...task.spec, permissions: { ...task.spec.permissions, ...request.permissions } } }, workdir) : undefined;
    // «В очередь» is a saved owner authorization. Dynamic availability is checked again by
    // the scheduler at the safe start boundary; immediate dispatch keeps the old refusal.
    const refused = permissionProblem ?? (request.mode === "queue" ? undefined : this.dispatchPrecheck(task, request.executor, workdir, request.model));
    if (refused) {
      await this.event(task, "handoff_refused", `Отправка не начата: ${refused}`, { executor: request.executor, model: request.model, effort: request.effort });
      throw new AgentOpsError("DISPATCH_REFUSED", refused, { executor: request.executor }, 409);
    }
    const text = request.prompt?.trim() ? request.prompt : currentHandoffPrompt(task, () => buildHandoffPrompt(task, { describeCheck, workspace: workdir })).text;
    if (text.length > HANDOFF_PROMPT_MAX) throw new AgentOpsError("BAD_REQUEST", `Промпт длиннее ${HANDOFF_PROMPT_MAX} символов.`, {}, 400);
    const changes: Array<[string, string]> = [];
    const stale = task.handoff.dispatches.at(-1);
    if (stale && ["sending", "accepted", "running"].includes(stale.state)) { stale.state = "failed"; stale.endedAt ??= this.iso(); stale.reason ??= "Исход попытки сверен владельцем; отправка закрыта."; }
    if (workdir !== task.workdir) {
      changes.push(["handoff_workspace", `Рабочая папка изменена владельцем: ${task.workdir ?? "нет"} → ${workdir}.`]);
      task.workdir = workdir; if (task.worktree) task.worktree = undefined;
    }
    if (request.isolation) task.spec.isolation = request.isolation;
    if (request.permissions) {
      const previous = task.spec.permissions ?? {};
      task.spec.permissions = { ...previous, ...(request.permissions.shell ? { shell: request.permissions.shell } : {}), ...(request.permissions.network !== undefined ? { network: request.permissions.network } : {}) };
      if (JSON.stringify(previous) !== JSON.stringify(task.spec.permissions)) changes.push(["handoff_permissions", `Права исполнителя заданы владельцем: ${JSON.stringify(task.spec.permissions)} (было ${JSON.stringify(previous)}).`]);
    }
    const promptVersion = this.pushPromptVersion(task, text, identity.id, request.prompt?.trim() ? "owner_edit" : task.handoff.prompts.length || task.spec.handoff?.prompt ? "submitted" : "generated");
    const deferred = request.mode === "queue";
    const dispatch: HandoffDispatch = { id: randomUUID(), requestKey: request.requestKey, by: identity.id, requestedAt: this.iso(), executor: request.executor, model: request.model,
      ...(request.effort ? { effort: request.effort } : {}), promptVersion, workspace: task.workdir, isolation: task.spec.isolation ?? "shared", permissions: { shell: task.spec.permissions?.shell, network: task.spec.permissions?.network },
      timeoutMinutes: Math.max(10, Math.min(600, Math.round(request.timeoutMinutes ?? 180))), state: deferred ? "scheduled" : "sending", ...(deferred ? { deferred: true } : {}) };
    task.handoff.dispatches.push(dispatch);
    // The owner took the task over: no automatic routing, ladder or retries from now on; the previous attempts stay.
    task.spec.dispatch = "manual"; task.spec.executor = request.executor;
    delete task.excludedExecutors[request.executor];
    task.modelTier = undefined; task.resourceOrigin = "owner"; task.ownerReason = undefined;
    task.strategy = `manual-${task.handoff.dispatches.length}`; task.strategyStartAttempt = task.attempts.at(-1)?.n ?? 0;
    if (task.attempts.some(attempt => attempt.changedFiles?.length)) task.spec.onPartial = "continue";
    task.finishedAt = undefined; task.pauseRequestedAt = undefined; task.nextAttemptAt = undefined; task.reviewPending = false;
    const queuedText = `В очереди: ${request.executor} · ${request.model}${request.effort ? ` · усилие ${request.effort}` : ""}. Запуск не начат; доступность, locks и ресурсы проверю в безопасный момент.`;
    await this.setState(task, deferred ? "paused" : "queued", deferred ? queuedText : `Отправляется: ${request.executor} · ${request.model}${request.effort ? ` · усилие ${request.effort}` : ""}. Исполнитель ещё не подтвердил приём.`, "handoff_dispatch",
      { dispatchId: dispatch.id, executor: dispatch.executor, model: dispatch.model, effort: dispatch.effort ?? null, promptVersion, by: identity.id });
    for (const [type, message] of changes) await this.event(task, type, message);
    this.kick();
    return { task, dispatch, deduplicated: false };
  }

  /** A result that still lies in another agent's worktree is invisible to a task starting from the main branch. */
  private dependencyReady(task: AgentTask, id: string): boolean {
    const child = this.tasks.get(id);
    if (child?.state !== "verified") return false;
    if (!awaitsIntegration(child)) return true;
    return !task.workdir || resolve(task.worktree?.repo ?? task.workdir).toLowerCase() !== resolve(child.worktree!.repo).toLowerCase();
  }
  private dependencyReason(id: string): string {
    const child = this.tasks.get(id), title = child ? `«${child.title}»` : id;
    return child?.state === "verified" ? `Ждёт, пока результат ${title} перенесут в Мастерскую.` : `Ждёт готового результата ${title}${child && ["failed", "cancelled"].includes(child.state) ? ": она закончилась без результата, нужна новая" : ""}.`;
  }

  /**
   * D-28 clarification: a queued authorization waits with the exact reason and the nearest re-check time, but an
   * obstacle that never clears is the owner's decision, not an endless wait: after QUEUE_ESCALATION_MS of the same
   * obstacle the task asks him to choose another executor, postpone or cancel. Dependencies and the computer mode
   * are not escalated — their cause is already the owner's own plan.
   */
  private async queueWait(task: AgentTask, dispatch: HandoffDispatch, reason: string, eventType: string,
    options: { escalate?: boolean; recheckMs?: number } = {}): Promise<void> {
    const text = `В очереди: ${reason}`;
    dispatch.waitingSince ??= this.iso();
    const waited = this.now() - Date.parse(dispatch.waitingSince);
    if (options.escalate !== false && waited >= QUEUE_ESCALATION_MS && task.state !== "blocked") {
      await this.block(task, "owner_decision", `Сохранённая отправка ${dispatch.executor} · ${dispatch.model} не может начаться уже ${Math.round(waited / 60_000)} мин: ${reason} Выберите другого исполнителя или модель, отложите или отмените — очередь сама это не решит.`, "handoff_queue_escalated");
      return;
    }
    // Only a refusal at the actual start boundary backs off; an observed obstacle is re-read on the next tick or kick,
    // so a freed quota or a released lock starts the saved authorization without an extra half-minute of waiting.
    if (options.recheckMs) task.nextAttemptAt = new Date(this.now() + options.recheckMs).toISOString();
    if (task.reason !== text) await this.setState(task, "paused", text, eventType, { dispatchId: dispatch.id });
  }

  /** A queued authorization waits here instead of becoming a failed manual dispatch when a slot is busy. */
  private async activateScheduledDispatch(task: AgentTask, dispatch: HandoffDispatch, awaited = new Set<string>()): Promise<void> {
    if (task.pauseRequestedAt || task.cancelRequestedAt || task.state === "verified" || task.state === "cancelled") return;
    if (task.nextAttemptAt && Date.parse(task.nextAttemptAt) > this.now()) return;
    const dependency = task.dependsOn?.find(id => !this.dependencyReady(task, id));
    if (dependency) {
      await this.queueWait(task, dispatch, this.dependencyReason(dependency), "handoff_wait_dependency", { escalate: false });
      return;
    }
    if (task.spec.runWhen === "computer_free" && (await this.deps.mode()).mode !== "free") {
      await this.queueWait(task, dispatch, "начнётся, когда включится режим «Компьютер свободен».", "handoff_wait_mode", { escalate: false });
      return;
    }
    const adapter = this.adapter(dispatch.executor);
    const selectionProblem = this.deps.validateManualDispatch
      ? await this.deps.validateManualDispatch({ executor: dispatch.executor, model: dispatch.model, effort: dispatch.effort }).catch(error => "Не удалось повторно проверить модель: " + (error instanceof Error ? error.message : String(error)))
      : undefined;
    if (selectionProblem) {
      await this.queueWait(task, dispatch, selectionProblem, "handoff_wait_model");
      return;
    }
    // The slot counter sees only started attempts. Releasing two tasks at once made the second one lose the slot and
    // step back for 30 seconds, and a less important task overtook it.
    const starting = [...this.tasks.values()].find(other => other !== task && ["queued", "waiting_executor", "waiting_resources"].includes(other.state)
      && activeDispatch(other)?.executor === dispatch.executor && activeDispatch(other)?.state === "sending" && activeDispatch(other)?.attemptN === undefined);
    const availability = this.deps.ledger.ownerAvailability(dispatch.executor, dispatch.model);
    const blocked = starting ? `исполнитель сейчас принимает задачу «${starting.title}».`
      : awaited.has(dispatch.executor) ? "этого исполнителя раньше ждёт более важная задача."
        : this.dispatchPrecheck(task, dispatch.executor, task.workdir, dispatch.model);
    if (starting || !availability.usable && availability.kind === "busy") awaited.add(dispatch.executor);
    if (blocked || !adapter) {
      await this.queueWait(task, dispatch, blocked ?? `Исполнитель ${dispatch.executor} больше недоступен в каталоге.`, "handoff_wait_safe_moment", { escalate: starting ? undefined : !availability.modelLimit });
      return;
    }
    const preview = await this.deps.dispatcher.preview({ ...adapter.resourceRequest(task, this.probes.get(adapter.id)), holder: task.id, agentId: task.agentId,
      purpose: `${task.id} · отложенная ручная отправка`, origin: "owner", requiresExplicitRuntimeConfirmation: true }).catch(() => ({ granted: false, reason: "Ресурсный допуск не подтверждён." }));
    if (!preview.granted) {
      await this.queueWait(task, dispatch, ("reason" in preview ? preview.reason : undefined) ?? "Ресурсный допуск не подтверждён.", "handoff_wait_resources");
      return;
    }
    if (activeDispatch(task) !== dispatch || dispatch.state !== "scheduled" || task.pauseRequestedAt || task.cancelRequestedAt || !["paused","queued"].includes(task.state)) return;
    dispatch.state = "sending"; dispatch.waitingSince = undefined;
    await this.setState(task, "queued", `Безопасный момент найден: отправляется ${dispatch.executor} · ${dispatch.model}.`, "handoff_queue_release", { dispatchId: dispatch.id });
  }

  /** Withdraws a dispatch that has not started; a running attempt is stopped with stopDispatch. */
  async withdrawDispatch(id: string, identity: AgentIdentity): Promise<AgentTask> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Отзывает отправку только владелец.", {}, 403);
    const task = this.require(id), dispatch = activeDispatch(task);
    if (!dispatch) throw new AgentOpsError("BAD_STATE", "Активной отправки нет.");
    if (this.running.has(id) || dispatch.attemptN !== undefined) throw new AgentOpsError("STILL_RUNNING", "Исполнитель уже запущен: используйте «Остановить попытку».");
    dispatch.state = "withdrawn"; dispatch.endedAt = this.iso(); dispatch.reason = "Отозвана владельцем до запуска.";
    await this.holdManual(task, "Отправка отозвана владельцем до запуска.");
    return task;
  }

  /** Stops the running attempt of a manual dispatch; the task, its files and history stay for another dispatch. */
  async stopDispatch(id: string, identity: AgentIdentity): Promise<AgentTask> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Останавливает попытку только владелец.", {}, 403);
    const task = this.require(id), running = this.running.get(id);
    if (!running || task.spec.dispatch !== "manual") throw new AgentOpsError("BAD_STATE", "Сейчас нет выполняющейся ручной попытки.");
    this.stopRequested.add(id);
    await this.event(task, "handoff_stop", "Владелец остановил попытку исполнителя.");
    running.controller.abort();
    return task;
  }

  private async tryStartManual(task: AgentTask): Promise<void> {
    const dispatch = activeDispatch(task);
    if (!dispatch || dispatch.attemptN !== undefined) { await this.holdManual(task, dispatch ? "Попытка этой отправки уже состоялась." : "Выберите продвинутого исполнителя и отправьте."); return; }
    if (dispatch.state === "scheduled") return;
    const dependency = task.dependsOn?.find(id => !this.dependencyReady(task, id));
    if (dependency) {
      await this.setState(task, dispatch.deferred ? "paused" : "waiting_executor", this.dependencyReason(dependency), "handoff_wait_dependency");
      return;
    }
    const selectionProblem = this.deps.validateManualDispatch
      ? await this.deps.validateManualDispatch({ executor: dispatch.executor, model: dispatch.model, effort: dispatch.effort }).catch(error => "Не удалось повторно проверить модель: " + (error instanceof Error ? error.message : String(error)))
      : undefined;
    if (selectionProblem) {
      if (dispatch.deferred) {
        dispatch.state = "scheduled"; dispatch.reason = selectionProblem.slice(0, 2000);
        await this.queueWait(task, dispatch, selectionProblem, "handoff_wait_model", { recheckMs: QUEUE_RECHECK_MS });
      } else {
        dispatch.state = "refused"; dispatch.endedAt = this.iso(); dispatch.reason = selectionProblem.slice(0, 2000);
        await this.holdManual(task, "Отправка не состоялась: " + selectionProblem);
      }
      return;
    }
    // An owner may withdraw or replace this exact dispatch during any asynchronous admission step.
    const current = () => activeDispatch(task) === dispatch && WAITING_STATES.has(task.state)
      && !task.cancelRequestedAt && !task.pauseRequestedAt && !this.closed;
    const refuse = async (reason: string) => {
      if (!current()) return;
      if (dispatch.deferred) {
        dispatch.state = "scheduled"; dispatch.reason = reason.slice(0, 2000);
        await this.queueWait(task, dispatch, reason, "handoff_wait_safe_moment", { recheckMs: QUEUE_RECHECK_MS });
        return;
      }
      dispatch.state = "refused"; dispatch.endedAt = this.iso(); dispatch.reason = reason.slice(0, 2000);
      await this.event(task, "handoff_refused", `Отправка не состоялась: ${reason}`, { dispatchId: dispatch.id });
      await this.holdManual(task, `Отправка не состоялась: ${reason}`);
    };
    const refused = this.dispatchPrecheck(task, dispatch.executor, task.workdir, dispatch.model);
    if (refused) { await refuse(refused); return; }
    const adapter = this.adapter(dispatch.executor)!;
    const reconciled = await this.reconcileEffects(task);
    if (!current()) return;
    if (!reconciled) { await this.setState(task, "unknown_outcome", "Исход внешнего действия неизвестен; сначала восстановить состояние. Повторное исполнение запрещено."); return; }
    if (task.spec.isolation === "worktree" && task.workdir && !task.worktree) {
      const repo = await gitTopLevel(task.workdir).catch(() => undefined);
      if (!current()) return;
      if (!repo) { await refuse("Изоляция в worktree требует git-репозитория в рабочей папке."); return; }
      const path = join(this.deps.worktreeRoot, task.id), branch = `agent/${task.id}`;
      const guard = this.deps.locks.tryAcquire([`service:git-worktree:${repo}`], { taskId: task.id, agentId: task.agentId });
      if (!guard.ok) { await refuse("Другой задаче сейчас создают worktree в этом репозитории; повторите через минуту."); return; }
      try { await createWorktree(repo, path, branch); }
      catch (error) { this.deps.locks.releaseOwner(task.id); await refuse(`Не удалось создать worktree: ${error instanceof Error ? error.message : error}`); return; }
      this.deps.locks.releaseOwner(task.id);
      task.worktree = { path, branch, repo }; task.workdir = path; dispatch.workspace = path;
      await this.event(task, "worktree", `Отдельный worktree ${path} на ветке ${branch}.`);
    }
    if (!current()) return;
    const lockKeys = task.workdir ? [workspaceLockKey(task.workdir)] : [];
    const lock = this.deps.locks.tryAcquire(lockKeys, { taskId: task.id, agentId: task.agentId });
    if (!lock.ok) { await refuse(`Рабочая папка занята: ${lock.conflicts.map(conflict => `${conflict.key} — задача ${conflict.heldBy}`).join("; ")}.`); return; }
    task.lockKeys = lockKeys;
    const request = adapter.resourceRequest(task, this.probes.get(adapter.id));
    const decision = await this.deps.dispatcher.acquire({ ...request, holder: task.id, agentId: task.agentId, purpose: `${task.id} · ${adapter.label} · поручение владельца`, origin: "owner", requiresExplicitRuntimeConfirmation: true, ttlMs: 5 * 60_000 });
    if (!current()) {
      if (decision.granted) this.deps.dispatcher.release(decision.lease.id, { measured: false });
      this.deps.locks.releaseOwner(task.id);
      task.lockKeys = [];
      await this.deps.store.saveTask(task);
      return;
    }
    if (!decision.granted) { this.deps.locks.releaseOwner(task.id); task.lockKeys = []; await refuse(`Недостаточно системных ресурсов: ${decision.reason}`); return; }
    task.routing = { checkedAt: this.iso(), preference: "subscription", candidates: [], selected: adapter.id };
    dispatch.deferred = false;
    await this.launch(task, adapter, decision.lease, dispatch);
  }

  /**
   * D-31 (owner, 23.12.2026: «они должны сами доходить до конца»): after a rejection or a break the task goes on with the
   * very executor, model and effort he chose, from the same files and with the remarks. Returns why it must not go on.
   */
  private async continueManual(task: AgentTask, why: string, options: { sameDefect?: number; retry?: boolean } = {}): Promise<string | undefined> {
    const dispatches = task.handoff?.dispatches ?? [], last = dispatches.at(-1), attempt = task.attempts.at(-1);
    if (!last || !attempt || attempt.dispatchId !== last.id) return "этой отправки не было";
    if (last.stopped) return last.stopped;
    if (task.pauseRequestedAt || task.cancelRequestedAt || last.state === "withdrawn" || attempt.failureClass === "cancelled") return "остановлено владельцем";
    const closed = this.closedGoalReason(task);
    if (closed) return closed;
    const series = dispatches.slice(dispatches.map(item => Boolean(item.auto)).lastIndexOf(false));
    const tries = series.filter(item => { const run = task.attempts.find(a => a.dispatchId === item.id); return run && run.outcome !== "unknown" && !(run.failureClass && NOT_A_TRY.has(run.failureClass)); }).length;
    const stop = task.effects?.some(effect => effect.state === "started" || effect.state === "unknown") ? "сначала нужно сверить исход внешнего действия"
      : attempt.failureClass === "auth" && series.filter(item => task.attempts.find(a => a.dispatchId === item.id)?.failureClass === "auth").length > 1 ? "исполнителю нужен вход владельца"
      : attempt.failureClass === "model_unavailable" ? "выбранная модель недоступна"
        : (options.sameDefect ?? 0) >= 2 ? "три раза подряд одно и то же замечание без изменения результата"
          : tries >= MANUAL_TRIES || series.length >= MANUAL_DISPATCHES ? `сделано попыток: ${tries}, а результат всё ещё не принят` : undefined;
    if (stop) { last.stopped = stop; return stop; }
    if (activeDispatch(task)) { last.state = "failed"; last.endedAt ??= attempt.endedAt ?? this.iso(); last.reason ??= "Работа прервана до подтверждения результата."; }
    const base = currentHandoffPrompt(task, () => buildHandoffPrompt(task, { describeCheck, workspace: task.workdir })).text;
    let text = buildContinuationPrompt(task, base);
    if (text.length > HANDOFF_PROMPT_MAX) text = buildContinuationPrompt({ ...task, result: undefined }, base);
    if (text.length > HANDOFF_PROMPT_MAX) { last.stopped = "описание работы с замечаниями слишком длинное"; return last.stopped; }
    const next: HandoffDispatch = { id: randomUUID(), requestKey: `auto:${last.id}`, by: "system", requestedAt: this.iso(), executor: last.executor, model: last.model, ...(last.effort ? { effort: last.effort } : {}),
      promptVersion: this.pushPromptVersion(task, text, "system", "continuation"), workspace: task.workdir, isolation: last.isolation, permissions: last.permissions, timeoutMinutes: last.timeoutMinutes, state: "scheduled", deferred: true, auto: true };
    task.handoff!.dispatches.push(next);
    task.strategy = `manual-${task.handoff!.dispatches.length}`; task.strategyStartAttempt = attempt.n;
    task.spec.executor = last.executor; delete task.excludedExecutors[last.executor];
    task.spec.onPartial = "continue"; task.finishedAt = undefined; task.reviewPending = false;
    task.nextAttemptAt = options.retry ? this.retryAt(task) : undefined;
    await this.setState(task, "paused", `В очереди: продолжу сама, исполнитель тот же (${last.executor} · ${last.model}). ${why}`.slice(0, 3000), "manual_continue", { dispatchId: next.id, after: last.id, tries });
    this.kick();
    return undefined;
  }

  /** A manual task between dispatches: «Готова к передаче» with the reason of the last outcome. */
  private async holdManual(task: AgentTask, reason: string): Promise<void> {
    task.nextAttemptAt = undefined;
    await this.setState(task, "paused", `Готова к передаче. ${reason}`.slice(0, 3000), "handoff_ready");
  }

  list(filter: { agentId?: string; states?: TaskState[]; limit?: number; archive?: "archived" | "unarchived" } = {}): AgentTask[] {
    return [...this.tasks.values()]
      .filter(task => (!filter.agentId || task.agentId === filter.agentId) && (!filter.states || filter.states.includes(task.state)))
      .filter(task => !filter.archive || Boolean(task.archivedAt && TERMINAL_STATES.has(task.state)) === (filter.archive === "archived"))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, filter.limit ?? 100);
  }

  events(id: string): Promise<TaskEvent[]> { return this.deps.store.readEvents(id); }
  eventHistory(id: string, limit?: number) { return this.deps.store.readEventHistory(id, limit); }
  log(id: string): Promise<string> { return this.deps.store.readLog(id); }

  // ---------------------------------------------------------------- submission

  /** Owner, the submitting agent, and agents of the same delegation chain may read a task; nobody else. */
  canRead(task: AgentTask, identity: AgentIdentity): boolean {
    if (identity.kind === "owner" || task.agentId === identity.id || task.chain.agents.includes(identity.id)) return true;
    // D-24: a power of attorney over other agents' tasks lets the session see them too.
    if (identity.grant?.scopes.some(scope => scope.startsWith("tasks."))) return true;
    const own = identity.taskId ? this.tasks.get(identity.taskId) : undefined;
    return Boolean(own && own.chain.rootTaskId === task.chain.rootTaskId);
  }

  requireReadable(id: string, identity: AgentIdentity): AgentTask {
    const task = this.require(id);
    if (!this.canRead(task, identity)) throw new AgentOpsError("NOT_YOUR_TASK", `Задача ${id} принадлежит другому агенту.`, {}, 403);
    return task;
  }

  submit(identity: AgentIdentity, input: TaskSpec, options: ManualPreparation & { inspectExisting?: boolean; scheduleJobId?: AgentTask["scheduleJobId"] } = {}) {
    if (typeof input?.idempotencyKey === "string" && input.idempotencyKey.startsWith(CHATGPT_BROWSER_KEY_PREFIX)) {
      return Promise.reject(new AgentOpsError("CALLER_KEY_RESERVED", "Этот ключ принадлежит регистрации действующего исполнителя.", {}, 400));
    }
    return this.saveSubmission(identity, input, options);
  }

  /** Internal boundary for integrations that already authenticated and authorized the running caller.
   * The caller obtains leases for individual operations through the tool performing them.
   */
  async registerCallerTask(identity: AgentIdentity, spec: TaskSpec, caller: CallerRegistration) {
    if (!spec.idempotencyKey || identity.taskId || spec.parentTaskId || spec.after?.length || spec.dispatch || spec.isolation === "worktree") {
      throw new AgentOpsError("BAD_SPEC", "Регистрация исполнителя требует ключа и самостоятельной задачи без диспетчеризации.", {}, 400);
    }
    const { task, deduplicated } = await this.saveSubmission(identity, spec, { caller });
    const run = task.state === "running" && this.callerTaskActive(task) ? this.running.get(task.id)?.caller : undefined;
    return { task, deduplicated, run };
  }

  callerTaskActive(task: AgentTask): boolean {
    return Boolean(task.callerExecution && task.state === "running" && !task.cancelRequestedAt && !task.pauseRequestedAt
      && !task.attempts.at(-1)?.endedAt && Date.parse(task.callerExecution.expiresAt) > this.now()
      && this.running.get(task.id)?.caller && !this.closed);
  }

  callerTaskSignal(task: AgentTask): AbortSignal | undefined {
    return this.running.get(task.id)?.caller?.signal;
  }

  private async saveSubmission(identity: AgentIdentity, input: TaskSpec, options: SubmissionOptions): Promise<SubmissionReceipt> {
    if (identity.kind === "anonymous") throw new AgentOpsError("IDENTITY_REQUIRED", "Поручения принимаются только от агента с токеном или от владельца.", {}, 401);
    const spec = normalizeSpec(input);
    if (spec.deadline && Date.parse(spec.deadline) <= this.now()) throw new AgentOpsError("BAD_SPEC", "Дедлайн уже прошёл.", {}, 400);
    // The first request may still be checking its workspace or saving the manifest.
    // Even allowDuplicate only permits a different request, never a replay of this one.
    if (!spec.idempotencyKey || typeof spec.idempotencyKey !== "string") return this.insertSubmission(identity, spec, options);
    const key = JSON.stringify([options.caller ? "caller" : "task", identity.id, spec.idempotencyKey]);
    const pending = this.pendingSubmissions.get(key);
    if (pending) return { task: (await pending).task, deduplicated: true };
    const receipt = this.insertSubmission(identity, spec, options);
    this.pendingSubmissions.set(key, receipt);
    try { return await receipt; }
    finally { this.pendingSubmissions.delete(key); }
  }

  private async insertSubmission(identity: AgentIdentity, spec: TaskSpec, options: SubmissionOptions): Promise<SubmissionReceipt> {
    if (spec.idempotencyKey) {
      const existing = this.submissionFor(identity, spec.idempotencyKey);
      if (existing) {
        // Preserve the original contract and effect journal. Only a legacy task that never ran can be adopted.
        if (options.caller && isLegacyChatgptBrowserTask(existing) && !existing.attempts.length && !existing.cancelRequestedAt
          && !existing.pauseRequestedAt && (WAITING_STATES.has(existing.state) || existing.state === "paused")) {
          await this.startCaller(existing, options.caller);
        }
        return { task: existing, deduplicated: true };
      }
    }
    const policy = identity.policy;
    const parent = identity.taskId ? this.tasks.get(identity.taskId) : spec.parentTaskId ? this.tasks.get(spec.parentTaskId) : undefined;
    if (spec.parentTaskId && !parent) throw new AgentOpsError("PARENT_NOT_FOUND", `Родительская задача ${spec.parentTaskId} не найдена.`, {}, 404);
    if (parent && !identity.taskId && parent.agentId !== identity.id && identity.kind !== "owner") throw new AgentOpsError("PARENT_NOT_OWNED", "Подзадачу можно создать только к своей задаче.", {}, 403);
    if (parent?.cancelRequestedAt || parent?.state === "cancelled") throw new AgentOpsError("PARENT_CANCELLED", "Отменённое поручение не может создавать новые подзадачи.");
    // Simplification step 1 (simple-policy.ts, 30.11.2026): an agent does not hand its work to itself. A sub-task
    // is allowed only inside the owner's own work — a step of a goal, or a chain the owner started.
    if (parent && simplePolicy() && identity.kind !== "owner") {
      const root = this.tasks.get(parent.chain.rootTaskId) ?? parent;
      if (!parent.spec.goalId && !spec.goalId && root.agentId !== "owner") throw new AgentOpsError("NO_SELF_DELEGATION", "Подзадачи создаются только в работе владельца (шаг цели или его поручение). Сделай задачу сам своими инструментами; если их не хватает — напиши об этом в answer.md и закончи.", {}, 403);
    }
    if (parent && identity.taskId) {
      const permission = parent.spec.permissions ?? {}, shellRank = { none: 0, tests: 1, workspace: 2 };
      if (spec.permissions?.network && !permission.network || spec.permissions?.fileWrite !== false && permission.fileWrite === false || shellRank[spec.permissions?.shell ?? "tests"] > shellRank[permission.shell ?? "tests"]) throw new AgentOpsError("PERMISSION_ESCALATION", "Подзадача не расширяет полномочия исходного поручения.", {}, 403);
      if (parent.spec.allowedExecutors?.length) spec.allowedExecutors = (spec.allowedExecutors ?? policy.allowedExecutors).filter(executor => parent.spec.allowedExecutors!.includes(executor));
    }

    if (!spec.goalId && parent?.spec.goalId) spec.goalId = parent.spec.goalId;
    // A sub-task inherits its parent's goal without a new check: the parent was already admitted to it.
    if (spec.goalId && spec.goalId !== parent?.spec.goalId) {
      if (!this.goals) throw new AgentOpsError("GOALS_UNAVAILABLE", "Слой целей не подключён.", {}, 503);
      this.goals.assertCanAttach(spec.goalId, identity);
    }
    for (const id of spec.after ?? []) {
      const before = this.tasks.get(id);
      if (!before) throw new AgentOpsError("BAD_SPEC", `Этап ${id} из after не найден.`, {}, 400);
      if (!this.canRead(before, identity) && !(spec.goalId && before.spec.goalId === spec.goalId)) throw new AgentOpsError("NOT_YOUR_TASK", `Этап ${id} принадлежит другому агенту.`, {}, 403);
      if (spec.goalId && before.spec.goalId !== spec.goalId) throw new AgentOpsError("BAD_SPEC", `Этап ${id} относится к другой цели.`, {}, 400);
    }

    let workdir: string | undefined;
    if (spec.workspace) {
      workdir = resolve(spec.workspace);
      const info = await stat(workdir).catch(() => undefined);
      if (!info?.isDirectory()) throw new AgentOpsError("WORKSPACE_NOT_FOUND", `Рабочая папка не найдена: ${workdir}`, {}, 400);
      if (!workspaceAllowed(workdir, policy.workspaceRoots)) throw new AgentOpsError("WORKSPACE_NOT_ALLOWED", `Папка ${workdir} вне разрешённых для агента ${identity.id}.`, { roots: policy.workspaceRoots }, 403);
      if (parent?.workdir && !workspaceAllowed(workdir, [parent.workdir]) && identity.taskId) throw new AgentOpsError("WORKSPACE_NOT_ALLOWED", "Подзадача исполнителя может работать только внутри папки своей задачи.", {}, 403);
      if (spec.isolation === "worktree" && !(await gitTopLevel(workdir))) throw new AgentOpsError("WORKTREE_NEEDS_GIT", "Изоляция worktree требует git-репозитория.", {}, 400);
    }

    const fingerprint = taskFingerprint(spec.goal, workdir);
    const chainAgents = parent ? [...parent.chain.agents, identity.id] : [identity.id];
    const depth = parent ? parent.chain.depth + 1 : 1;
    const rootTask = parent ? this.tasks.get(parent.chain.rootTaskId) : undefined;
    const rootPolicy = rootTask?.budgetPolicyId ? this.deps.registry.policy(rootTask.budgetPolicyId) : parent ? this.deps.registry.policyForAgent(rootTask?.agentId ?? parent.agentId) : policy;
    const maxDepth = Math.min(policy.maxDelegationDepth, rootPolicy.maxDelegationDepth);
    if (depth > maxDepth) throw new AgentOpsError("DELEGATION_TOO_DEEP", `Глубина делегирования ${depth} больше разрешённой ${maxDepth}.`, { depth, maxDepth });
    if (parent && parent.chain.fingerprints.includes(fingerprint)) {
      throw new AgentOpsError("DELEGATION_CYCLE", "Циклическое делегирование: эта же цель уже есть выше в цепочке.", { chain: parent.chain });
    }
    if (parent) {
      const budget = this.chainBudget(parent.chain.rootTaskId);
      if (budget.tasksLeft <= 0) throw new AgentOpsError("CHAIN_BUDGET_EXCEEDED", `Бюджет цепочки исчерпан: задач ${budget.tasksUsed} из ${budget.limits.tasks}.`, { budget });
      if (budget.activeMinutesLeft <= 0) throw new AgentOpsError("CHAIN_BUDGET_EXCEEDED", "Бюджет выполнения цепочки исчерпан.", { budget });
    }
    if (!spec.allowDuplicate) {
      const duplicate = [...this.tasks.values(), ...this.initialWrites].find(task => task.fingerprint === fingerprint && !TERMINAL_STATES.has(task.state));
      if (duplicate) throw new AgentOpsError("DUPLICATE_TASK", `Такое поручение уже есть: ${duplicate.id} (${duplicate.state}).`, { existingTaskId: duplicate.id });
    }
    const today = this.iso().slice(0, 10);
    const todayCount = [...this.tasks.values(), ...this.initialWrites].filter(task => task.agentId === identity.id && task.createdAt.startsWith(today)).length;
    if (todayCount >= policy.dailyTaskLimit) throw new AgentOpsError("DAILY_LIMIT", `Дневной лимит поручений агента (${policy.dailyTaskLimit}) исчерпан.`);

    const id = `t-${this.iso().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8)}`;
    const at = this.iso();
    const task: AgentTask = {
      ...(options.scheduleJobId !== undefined ? { scheduleJobId: options.scheduleJobId } : {}),
      id, spec, title: spec.handoff?.card?.title?.trim() || spec.title?.trim() || spec.goal.split(/\r?\n/)[0].slice(0, 90),
      // D-28: a manual task waits for the owner's choice of an advanced executor; nothing runs it automatically.
      state: spec.dispatch === "manual" ? "paused" : "queued", reason: spec.dispatch === "manual" ? READY_REASON : "Поставлена в очередь",
      ...(spec.dispatch === "manual" || spec.handoff?.prompt ? { handoff: { prompts: spec.handoff?.prompt ? [{ n: 1, text: spec.handoff.prompt, at: this.iso(), by: identity.id, source: "submitted" as const }] : [], dispatches: [] } } : {}),
      agentId: identity.id,
      resourceOrigin: identity.kind === "owner" || Boolean(identity.taskId && parent?.resourceOrigin === "owner") ? "owner" : "agent",
      chain: { rootTaskId: parent?.chain.rootTaskId ?? id, parentTaskId: parent?.id, depth, agents: chainAgents, fingerprints: [...(parent?.chain.fingerprints ?? []), fingerprint] },
      fingerprint, priority: Math.max(0, Math.min(policy.maxPriority, spec.priority ?? 50)), createdAt: at, updatedAt: at,
      excludedExecutors: {}, attempts: [], workdir, lockKeys: [], waiting: {since:at,minutes:0,resourceMinutes:0,pausedMinutes:0},
      ...(spec.after?.length ? { dependsOn: [...new Set(spec.after)] } : {})
    };
    this.assertGoalOpen(task); // Also covers inherited goals and asynchronous workspace checks.
    task.contract = contractFor(spec);
    task.evidence = []; task.reviews = []; task.reviewRuns = [];
    task.effects = (spec.effects ?? []).map(effect => ({ ...effect, state: "pending" }));
    if (options.inspectExisting) {
      task.state = "awaiting_verification"; task.reason = "Приёмщик независимо проверит уже предоставленный результат; выполнение не утверждается.";
      task.attempts = [{ n: 1, executor: "external", startedAt: at, endedAt: at, outcome: "unknown", strategy: "inspect_existing" }];
      task.reviewPending = true;
    }
    if (spec.budget) task.spec.budget = { ...spec.budget, wallMinutes: Math.min(spec.budget.wallMinutes ?? DEFAULT_WALL_MINUTES, rootPolicy.chainBudget.wallMinutes) };
    if (options.caller) {
      return { task: await this.startCaller(task, options.caller), deduplicated: false };
    }
    this.initialWrites.add(task);
    try {
      if (options.prepareInputs) await options.prepareInputs(task, this.deps.store.taskDirectory(task.id));
      await this.persist(task, "submitted", `Поручение принято от ${identity.id}${parent ? ` (подзадача ${parent.id}, глубина ${depth})` : ""}.`, { spec });
      // Cancellation cannot see children while their first manifest is being saved.
      if (this.hasCancelledParent(task)) return await this.cancelBeforePublication(task);
      this.tasks.set(id, task);
    } finally { this.initialWrites.delete(task); }
    this.kick();
    return { task, deduplicated: false };
  }

  private hasCancelledParent(task: AgentTask): boolean {
    let id = task.chain.parentTaskId;
    if (!id) return false;
    const visited = new Set<string>();
    while (id && !visited.has(id)) {
      visited.add(id);
      const parent = this.tasks.get(id);
      if (!parent) break;
      if (parent.cancelRequestedAt || parent.state === "cancelled") return true;
      id = parent.chain.parentTaskId;
    }
    return false;
  }

  private async cancelBeforePublication(task: AgentTask): Promise<never> {
    task.cancelRequestedAt = this.iso();
    task.pauseRequestedAt = undefined;
    await this.finish(task, "cancelled", "Родительское поручение отменено во время регистрации подзадачи.");
    this.tasks.set(task.id, task);
    throw new AgentOpsError("PARENT_CANCELLED", "Родительское поручение отменено.", { taskId: task.id });
  }

  private async startCaller(task: AgentTask, caller: CallerRegistration) {
    this.assertGoalOpen(task);
    if (this.closed) throw new AgentOpsError("SERVICE_CLOSED", "Служба задач останавливается.", {}, 503);
    const keys = task.workdir ? [workspaceLockKey(task.workdir)] : [];
    const lock = this.deps.locks.tryAcquire(keys, { taskId: task.id, agentId: task.agentId });
    if (!lock.ok) throw new AgentOpsError("WORKSPACE_BUSY", "Рабочая папка задачи занята.", {}, 409);
    const registeredAt = this.iso();
    const expiresAt = new Date(this.now() + caller.timeoutMs).toISOString();
    const original = this.tasks.get(task.id);
    const recorded: AgentTask = { ...task, state: "running", reason: caller.label,
      callerExecution: { expiresAt }, executor: caller.executor, resourceOrigin: caller.resourceOrigin,
      startedAt: registeredAt, updatedAt: registeredAt, lockKeys: keys, ownerWaitNotifiedAt: undefined,
      nextAttemptAt: undefined, routing: undefined,
      attempts: [{ n: 1, executor: caller.executor, startedAt: registeredAt, modelCalls: [],
        ...(caller.declaredEffectsOnly ? { externalEffects: "none" } : {}) }]
    };
    try {
      await this.deps.store.saveTask(recorded);
    } catch (error) {
      this.deps.locks.releaseOwner(task.id);
      throw error;
    }
    if (this.closed) {
      this.deps.locks.releaseOwner(task.id);
      throw new AgentOpsError("SERVICE_CLOSED", "Служба задач останавливается.", {}, 503);
    }
    if (original && (task.cancelRequestedAt || task.pauseRequestedAt || TERMINAL_STATES.has(task.state))) {
      this.deps.locks.releaseOwner(task.id);
      return task;
    }
    if (original) Object.assign(task, recorded);
    else this.tasks.set(task.id, task = recorded);
    const controller = new AbortController();
    const run: CallerRun = {
      token: this.deps.registry.issueTaskToken(task.id, Math.max(1, Date.parse(expiresAt) - this.now())),
      signal: controller.signal, expiresAt,
      settle: outcome => this.completeCaller(task, outcome)
    };
    const timeout = setTimeout(() => {
      void run.settle({ ok: false, failureClass: "timeout", message: "Истёк срок действия интерактивного билета." })
        .catch(error => this.recoverVerificationError(task, error));
    }, Math.max(1, Date.parse(expiresAt) - this.now()));
    timeout.unref();
    this.running.set(task.id, { controller, timeout, caller: run });
    await this.event(task, "caller_registered", caller.label, { executor: caller.executor, expiresAt });
    return task;
  }

  private async completeCaller(task: AgentTask, outcome: ExecutorOutcome) {
    const run = this.running.get(task.id);
    if (this.closed || !run?.caller) return;
    this.running.delete(task.id);
    clearTimeout(run.timeout);
    const attempt = task.attempts.at(-1)!;
    attempt.endedAt = this.iso();
    attempt.outcome = outcome.ok ? "succeeded" : outcome.failureClass === "cancelled" ? "cancelled" : "failed";
    attempt.model = outcome.model;
    attempt.provider = outcome.provider;
    attempt.failureClass = outcome.failureClass;
    attempt.error = outcome.ok ? undefined : outcome.message;
    if (!outcome.ok) run.controller.abort(outcome.message);
    if (task.cancelRequestedAt) {
      await this.finish(task, "cancelled", outcome.message);
    } else if (!outcome.ok && (!(await this.reconcileEffects(task))
      || task.spec.permissions?.network && !task.effects?.length && !provenNoExternalEffects(task))) {
      this.deps.locks.releaseOwner(task.id); task.lockKeys = [];
      await this.setState(task, "unknown_outcome", `${outcome.message} Исход внешнего действия требует сверки.`);
    } else if (!outcome.ok) {
      await this.finish(task, "failed", outcome.message);
    } else {
      attempt.changedFiles = changedPaths(attempt.baseline, await this.snapshot(task.workdir));
      task.result = { summary: outcome.summary ?? outcome.message, executor: attempt.executor, model: outcome.model, provider: outcome.provider,
        changedFiles: attempt.changedFiles, checks: [], workdir: task.workdir,
        cost: { tier: "local", providerCost: 0, note: "Регистрация действующего клиента без запуска модели Мастерской." } };
      task.reviewPending = true;
      this.deps.locks.releaseOwner(task.id); task.lockKeys = [];
      await this.setState(task, "awaiting_verification", outcome.message, "caller_handed_in");
      this.kick();
    }
  }

  /** D-15: majors that did not block the accepted design reach the implementation stage as constraints to honour. */
  private designConstraints(task: AgentTask): string {
    const carried = (task.spec.after ?? []).map(id => this.tasks.get(id)).filter((t): t is AgentTask => t?.state === "verified")
      .flatMap(t => Object.values(t.goldfish ?? {}).filter(s => s.mode === "design" && s.converged).flatMap(s => s.carried ?? []));
    if (!carried.length) return "";
    return "\n\nОграничения из ревью принятого проекта (D-15): эти замечания не блокировали проект, но реализация обязана их учесть; соответствие проверят тесты и ревью кода.\n"
      + carried.slice(0, 20).map(f => `- [${f.id}] ${f.scope}: ${f.issue} → ${f.recommendation}`).join("\n").slice(0, 6000);
  }

  chainBudget(rootTaskId: string) {
    const root = this.tasks.get(rootTaskId);
    const members = [...this.tasks.values(), ...this.initialWrites].filter(task => task.chain.rootTaskId === rootTaskId);
    const policy = root?.budgetPolicyId ? this.deps.registry.policy(root.budgetPolicyId) : this.deps.registry.policyForAgent(root?.agentId ?? "unknown");
    const limits = {
      tasks: policy.chainBudget.tasks,
      wallMinutes: Math.min(policy.chainBudget.wallMinutes, root?.spec.budget?.wallMinutes ? root.spec.budget.wallMinutes * 4 : policy.chainBudget.wallMinutes),
      // Runs the owner added himself («Продлить») come on top of every automatic ceiling.
      // D-14: for agent chains the policy value is only the starting allocation; it grows by the quota ledger.
      subscriptionRuns: (root?.agentId === "owner" ? Math.min(policy.chainBudget.subscriptionRuns, root.spec.budget?.subscriptionRuns ?? policy.chainBudget.subscriptionRuns)
        : root?.spec.budget?.subscriptionRuns ?? policy.chainBudget.subscriptionRuns) + (root?.ownerExtraRuns ?? 0)
    };
    const subscriptionRuns = members.reduce((sum, task) => sum + task.attempts.reduce((runs, attempt) => runs + (attempt.modelCalls ? attempt.modelCalls.filter(call => call.tier === "subscription").length : this.adapter(attempt.executor)?.profile.costTier === "subscription" ? 1 : 0), 0)
      // Goldfish review has its own cap (check.maxRuns); the quota ledger still guards the real subscription quota.
      + (task.reviewRuns ?? []).filter(run => run.purpose !== "goldfish" && this.adapter(run.executor)?.profile.costTier === "subscription").length, 0);
    const activeMinutes = members.reduce((sum, task) => sum + this.activeMinutes(task), 0);
    const activeLimit = (root?.spec.budget?.activeMinutes ?? limits.wallMinutes) + (root?.ownerExtraMinutes ?? 0);
    const until = members.length && members.every(task => TERMINAL_STATES.has(task.state)) ? Math.max(...members.map(task => Date.parse(task.finishedAt ?? task.updatedAt))) : this.now();
    const wallMinutes = root ? (until - Date.parse(root.createdAt)) / 60_000 : 0;
    // D-14, 12.11.2026: the run counter is gone for good. It was "only a starting allocation that grows", and every
    // growth still ended an attempt; four of them closed a working Codex on the FL.ru task. Subscription work stops
    // only by the quota ledger (5 h / week). The one cap left is a number the owner typed for his own task.
    const ownerCap = root?.spec.budget?.subscriptionRuns !== undefined && (root.agentId === "owner"
      || Boolean(root.budgetHistory?.some(entry => entry.by === "owner" && entry.next?.subscriptionRuns !== entry.previous?.subscriptionRuns)));
    return { limits, tasksUsed: members.length, tasksLeft: limits.tasks - members.length, subscriptionRunsUsed: subscriptionRuns,
      subscriptionRunsLeft: ownerCap ? limits.subscriptionRuns - subscriptionRuns : Number.POSITIVE_INFINITY, wallMinutesUsed: Math.round(wallMinutes), wallMinutesLeft: Math.round(limits.wallMinutes - wallMinutes), activeMinutesUsed: activeMinutes, activeMinutesLeft: Math.max(0, activeLimit-activeMinutes) };
  }

  private activeMinutes(task: AgentTask) {
    const duration = (start: string, end?: string) => Math.max(0, (end ? Date.parse(end) : this.now()) - Date.parse(start));
    return (task.attempts.filter(a => a.executor !== "external" && (!a.resourceWait || a.modelCalls?.some(call=>call.ok) || a.toolCalls?.length)).reduce((sum,a) => sum + duration(a.startedAt,a.endedAt),0) + (task.reviewRuns ?? []).reduce((sum,r) => sum + duration(r.startedAt,r.endedAt),0))/60000;
  }

  budgetUsage(task: AgentTask) {
    const until = TERMINAL_STATES.has(task.state) ? Date.parse(task.finishedAt ?? task.updatedAt) : this.now();
    const wall = Math.max(0, (until - Date.parse(task.createdAt)) / 60000), limit = task.spec.budget?.wallMinutes ?? DEFAULT_WALL_MINUTES;
    // Same rule as chainBudget: Goldfish has its own cap (check.maxRuns), so its runs never spend the task's executor runs.
    const runs = task.attempts.reduce((sum, attempt) => sum + (attempt.modelCalls ? attempt.modelCalls.filter(call => call.tier === "subscription").length : this.adapter(attempt.executor)?.profile.costTier === "subscription" ? 1 : 0), 0) + (task.reviewRuns ?? []).filter(run => run.purpose !== "goldfish" && this.adapter(run.executor)?.profile.costTier === "subscription").length;
    const active = this.activeMinutes(task), activeLimit = (task.spec.budget?.activeMinutes ?? limit) + (task.ownerExtraMinutes ?? 0);
    const interval = task.waiting ? Math.max(0,(this.now()-Date.parse(task.waiting.since))/60000) : 0;
    const resourceWait = task.attempts.filter(a=>a.resourceWait && !a.modelCalls?.some(call=>call.ok) && !a.toolCalls?.length).reduce((sum,a)=>sum+Math.max(0,(Date.parse(a.endedAt??a.startedAt)-Date.parse(a.startedAt))/60000),0);
    return { wallMinutesUsed: Math.round(wall * 10) / 10, wallMinutesLeft: Math.max(0, Math.round((limit - wall) * 10) / 10), wallMinutesLimit: limit,
      activeMinutesUsed: active, activeMinutesLeft: Math.max(0,activeLimit-active), activeMinutesLimit: activeLimit,
      waitingMinutes: (task.waiting?.minutes??0)+(WAITING_STATES.has(task.state)||task.waiting?.reason?interval:0), resourceWaitingMinutes: (task.waiting?.resourceMinutes??0)+(task.state==="waiting_resources"||task.waiting?.reason==="resource"?interval:0)+resourceWait,
      pausedMinutes: (task.waiting?.pausedMinutes??0)+(task.state==="paused"?interval:0),
      subscriptionRunsUsed: runs, subscriptionRunsLimit: task.spec.budget?.subscriptionRuns !== undefined ? task.spec.budget.subscriptionRuns + (task.ownerExtraRuns ?? 0) : this.chainBudget(task.chain.rootTaskId).limits.subscriptionRuns,
      attemptsUsed: task.attempts.filter(attempt => attempt.executor !== "external").length, attemptsLimit: this.attemptCap(task), providerCost: 0,
      deadline: task.spec.deadline ?? null };
  }

  /**
   * What may still be spent on this task now: its own active budget, the chain's, and the explicit deadline.
   * Waiting (queue, work window, resources, quota) is not active time, so wall-clock age since submission
   * (wallMinutesUsed) is reported but never blocks; only `deadline` is a wall-clock limit.
   */
  timeLeftMs(task: AgentTask): { ms: number; reason: string } {
    const own = (task.spec.budget?.activeMinutes ?? task.spec.budget?.wallMinutes ?? DEFAULT_WALL_MINUTES) + (task.ownerExtraMinutes ?? 0) - this.activeMinutes(task);
    const chain = this.chainBudget(task.chain.rootTaskId).activeMinutesLeft;
    const deadline = deadlineLeftMs(task, this.now());
    return [
      { ms: own * 60_000, reason: "Исчерпан бюджет выполнения задачи (активное время исполнителя и Приёмщика); результат ещё не принят." },
      { ms: chain * 60_000, reason: "Исчерпан бюджет выполнения цепочки поручений (активное время исполнителей, Приёмщика и продолжений)." },
      ...(deadline !== undefined ? [{ ms: deadline, reason: "Наступил явный дедлайн задачи; результат ещё не принят." }] : [])
    ].sort((a, b) => a.ms - b.ms)[0];
  }

  // ---------------------------------------------------------------- control

  async reviseBudget(id: string, identity: AgentIdentity, patch: { wallMinutes?: number; activeMinutes?: number; subscriptionRuns?: number; maxAttempts?:number }, reason: string) {
    if (identity.kind !== "owner" || !reason?.trim()) throw new AgentOpsError("OWNER_ONLY", "Пересмотреть бюджет может только владелец с основанием; счётчики сохраняются.", {}, 403);
    const task=this.require(id); if (this.running.has(id) || this.verifying.has(id) || this.watching.has(id)) throw new AgentOpsError("STILL_RUNNING", "Бюджет меняется между этапами.");
    if (Object.keys(patch).some(key=>!["wallMinutes","activeMinutes","subscriptionRuns","maxAttempts"].includes(key))) throw new AgentOpsError("BAD_SPEC", "Меняется только бюджет, не полномочия или правила выявления повторов.");
    const {maxAttempts,...allocation}=patch, previousMaxAttempts=task.spec.retry?.maxAttempts??4;
    if(maxAttempts!==undefined && maxAttempts!==previousMaxAttempts+1)throw new AgentOpsError("BAD_SPEC","Владелец может явно выделить только одну дополнительную попытку за пересмотр; история и защита повторов сохраняются.");
    const next={...task.spec.budget,...allocation}; normalizeSpec({...task.spec,budget:next,retry:{...task.spec.retry,maxAttempts:maxAttempts??previousMaxAttempts}});
    if ((next.wallMinutes??DEFAULT_WALL_MINUTES)>identity.policy.chainBudget.wallMinutes || (next.activeMinutes??0)>identity.policy.chainBudget.wallMinutes || (next.subscriptionRuns??0)>identity.policy.chainBudget.subscriptionRuns) throw new AgentOpsError("CHAIN_BUDGET_EXCEEDED", "Пересмотр не может превышать действующий лимит владельца.");
    const used=this.budgetUsage(task).subscriptionRunsUsed;
    (task.budgetHistory??=[]).push({at:this.iso(),by:identity.id,reason,previous:structuredClone(task.spec.budget),next:structuredClone(next),subscriptionRunsUsed:used,...(maxAttempts!==undefined?{previousMaxAttempts,nextMaxAttempts:maxAttempts,attemptsUsed:task.attempts.filter(a=>!a.resourceWait&&a.executor!=="external").length}:{})});
    task.spec.budget=next; task.budgetPolicyId=identity.policy.id;
    if(maxAttempts!==undefined)task.spec.retry={...task.spec.retry,maxAttempts};
    await this.persist(task,"budget_revised",`${reason}; использовано ${used} подписочных шагов, счётчики не обнулены.`);
    return task;
  }

  /**
   * «Продлить» from the owner: subscription runs are a flat-fee quota, and only the owner may go past the automatic
   * ceilings. The extra runs are added to the chain and to the task itself; history keeps who, when and why.
   */
  async ownerExtendRuns(id: string, identity: AgentIdentity, extra: number, reason: string): Promise<AgentTask> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Добавить запуски сверх потолка может только владелец.", {}, 403);
    if (!Number.isInteger(extra) || extra < 1 || extra > 48) throw new AgentOpsError("BAD_REQUEST", "Добавить можно от 1 до 48 запусков за раз.", {}, 400);
    const task = this.require(id);
    const root = this.tasks.get(task.chain.rootTaskId) ?? task;
    for (const target of new Set([root, task])) {
      const chain = this.chainBudget(root.id);
      const used = target === root ? chain.subscriptionRunsUsed : this.budgetUsage(target).subscriptionRunsUsed;
      // Room is counted from what is already used: after the press there are always `extra` fresh runs.
      const base = target === root ? chain.limits.subscriptionRuns - (root.ownerExtraRuns ?? 0) : target.spec.budget?.subscriptionRuns;
      const current = target.ownerExtraRuns ?? 0;
      target.ownerExtraRuns = base === undefined ? current + extra : Math.max(current + extra, used + extra - base);
      // A delayed timeout can exceed the old allocation by hours. Like runs, time must
      // provide fresh headroom from actual usage, not add an hour to an already spent limit.
      const activeUsed = target === root ? chain.activeMinutesUsed : this.activeMinutes(target);
      const activeBase = target === root ? target.spec.budget?.activeMinutes ?? chain.limits.wallMinutes : target.spec.budget?.activeMinutes ?? target.spec.budget?.wallMinutes ?? DEFAULT_WALL_MINUTES;
      target.ownerExtraMinutes = Math.max((target.ownerExtraMinutes ?? 0) + 60, activeUsed + 60 - activeBase);
      (target.budgetHistory ??= []).push({ at: this.iso(), by: identity.id, reason: `+${extra} подписочных запусков от владельца: ${reason}`, previous: structuredClone(target.spec.budget), next: structuredClone(target.spec.budget), subscriptionRunsUsed: used });
      await this.persist(target, "budget_revised", `Владелец добавил ${extra} подписочных запусков сверх автоматического потолка (использовано ${used}). ${reason}`);
    }
    return task;
  }

  async archive(id: string, identity: AgentIdentity, archived: boolean): Promise<AgentTask> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Архив поручений доступен владельцу.", {}, 403);
    const task = this.require(id);
    if (archived && !TERMINAL_STATES.has(task.state)) throw new AgentOpsError("TASK_NOT_TERMINAL", "Архивировать можно завершённое поручение.", {}, 409);
    const previous = task.archivedAt;
    if (Boolean(previous) === archived) return task;
    const next = archived ? this.iso() : undefined;
    task.archivedAt = next;
    try { await this.deps.store.saveTask(task); }
    catch (error) {
      if (task.archivedAt === next) task.archivedAt = previous;
      throw error;
    }
    await this.event(task, archived ? "task_archived" : "task_unarchived", archived ? "Владелец перенёс завершённое поручение в архив." : "Владелец вернул поручение из архива.");
    return task;
  }

  /** «Больше не нужно»: a paused or waiting task is cancelled with that reason and leaves the board; its file and journal stay. */
  async closeObsolete(id: string, identity: AgentIdentity): Promise<AgentTask> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Закрыть поручение как ненужное может владелец.", {}, 403);
    const task = this.require(id);
    if (TERMINAL_STATES.has(task.state)) return this.archive(id, identity, true);
    if (task.state !== "paused" && !WAITING_STATES.has(task.state) || this.running.has(id) || this.watching.has(id) || this.verifying.has(id) || task.effects?.some(effect => effect.state === "started" || effect.state === "unknown"))
      throw new AgentOpsError("TASK_BUSY", "Поручение ещё работает или ждёт сверки внешнего действия. Сначала останови его и проверь исход.", {}, 409);
    await this.cancel(id, identity, "Закрыто как ненужное");
    return this.archive(id, identity, true);
  }

  /** Old test runs leave the board in one press. Reversible per task, and nothing but tests is touched. */
  async archiveOldTests(identity: AgentIdentity, olderThanMs = OLD_TEST_MS): Promise<string[]> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Архив поручений доступен владельцу.", {}, 403);
    const old = [...this.tasks.values()].filter(task => isOldTest(task, this.now(), olderThanMs));
    for (const task of old) await this.archive(task.id, identity, true);
    return old.map(task => task.id);
  }

  async cancel(id: string, identity: AgentIdentity, reason = "Отмена"): Promise<AgentTask> {
    const task = this.require(id);
    this.assertControl(task, identity, "tasks.control_any", "cancel");
    if (TERMINAL_STATES.has(task.state)) return task;
    task.cancelRequestedAt = this.iso();
    task.pauseRequestedAt = undefined;
    this.verifying.get(id)?.abort();
    for (const child of this.tasks.values()) if (child.chain.parentTaskId === id && !TERMINAL_STATES.has(child.state)) await this.cancel(child.id, this.deps.registry.owner("cancel delegated descendants"), `Отмена родительской задачи ${id} (${identity.id})`);
    const run = this.running.get(id);
    if (run?.caller) {
      await run.caller.settle({ ok: false, failureClass: "cancelled", message: `${reason} (${actorOf(identity)}).` });
    } else if (run) {
      run.controller.abort();
      const pid = task.attempts.at(-1)?.pid;
      if (pid) killProcessTree(pid);
      await this.persist(task, "cancel_requested", `${reason}: процесс исполнителя останавливается.`, { by: actorOf(identity) });
    } else if (task.state === "unknown_outcome" && this.watching.has(id)) {
      const attempt = task.attempts.at(-1);
      if (attempt?.pid && await this.alive(attempt.pid, attempt.pidImage)) killProcessTree(attempt.pid);
      this.watching.delete(id);
      await this.finish(task, "cancelled", `${reason} (${actorOf(identity)}).`);
    } else {
      await this.finish(task, "cancelled", `${reason} (${actorOf(identity)}).`);
    }
    return task;
  }

  /** The system ends a task it owns the reason for (a closed goal, an orphan); `why` names that reason in the journal. */
  cancelAsSystem(id: string, why: string, reason: string): Promise<AgentTask> { return this.cancel(id, this.deps.registry.owner(why), reason); }

  /** Pause at the current stage boundary; never start another stage while paused. */
  async pause(id: string, identity: AgentIdentity): Promise<AgentTask> {
    const task = this.require(id); this.assertControl(task, identity, "tasks.control_any", "pause");
    if (task.state === "verified" && task.spec.foreman) {
      task.pauseRequestedAt = this.iso(); this.verifying.get(id)?.abort();
      await this.persist(task, "foreman_monitor_paused", "Мониторинг принятой задачи приостановлен; прежняя приёмка сохранена."); return task;
    }
    if (TERMINAL_STATES.has(task.state)) return task;
    task.pauseRequestedAt = this.iso();
    this.verifying.get(id)?.abort();
    if (this.running.has(id) && !task.callerExecution) await this.persist(task, "pause_requested", "Пауза после текущего этапа исполнителя; новые этапы не запускаются.", { by: actorOf(identity) });
    else await this.setState(task, "paused", "Приостановлена поручителем; состояние и доказательства сохранены.", "state", { by: actorOf(identity), action: "pause" });
    return task;
  }

  async resume(id: string, identity: AgentIdentity): Promise<AgentTask> {
    const task = this.require(id); this.assertControl(task, identity, "tasks.control_any", "resume");
    if (task.state === "verified" && task.spec.foreman && task.pauseRequestedAt) {
      task.pauseRequestedAt = undefined; if (task.foreman) task.foreman.nextCheckAt = this.iso();
      await this.persist(task, "foreman_monitor_resumed", "Мониторинг принятой задачи возобновлён."); this.kick(); return task;
    }
    if (task.state !== "paused") throw new AgentOpsError("BAD_STATE", "Возобновить можно приостановленную задачу.");
    this.assertGoalOpen(task);
    task.pauseRequestedAt = undefined;
    // Resume means "now": a stale wait for an executor recheck does not survive it.
    task.nextAttemptAt = undefined;
    if (task.callerExecution || isLegacyChatgptBrowserTask(task)) {
      const live = this.running.get(id)?.caller;
      await this.setState(task, live ? "running" : task.reviewPending ? "awaiting_verification" : "paused",
        live ? "Интерактивное поручение возобновлено." : "Активного билета нет. Продолжение доступно из исходного чата с прежним ключом.");
      this.kick();
      return task;
    }
    if (task.proof?.obstacle) { task.proof.obstacle = undefined; task.proof.prepAttempts = 0; }
    // Unknown external effects must still be reconciled; resume is no authorization to repeat them.
    await this.setState(task, task.reviewPending ? "awaiting_verification" : "queued", "Возобновлена поручителем.", "state", { by: actorOf(identity), action: "resume" }); this.kick(); return task;
  }

  /** Why the saved result cannot be checked again now; undefined when it can. */
  private recheckProblem(task: AgentTask): string | undefined {
    const last = task.attempts.at(-1);
    if (!last) return "Исполнитель ещё не работал: проверять нечего.";
    if (task.callerExecution || task.archivedAt || task.cancelRequestedAt || ["cancelled", "verified", "unknown_outcome"].includes(task.state)) return "В этом состоянии повторная проверка недоступна.";
    if (this.running.has(task.id) || this.watching.has(task.id) || this.verifying.has(task.id) || activeDispatch(task)) return "Дождись конца текущего этапа.";
    if (task.effects?.some(effect => effect.state === "unknown" || effect.state === "started")) return "Сначала сверь исход внешнего действия.";
    if (task.state === "awaiting_verification" && !task.proof?.obstacle) return "Проверка уже идёт или ждёт своей очереди.";
    return undefined;
  }

  /** Check the saved result again. The executor is never started, and the workspace is not changed except for dependencies. */
  async recheck(id: string, identity: AgentIdentity, options: { allowNetwork?: boolean } = {}): Promise<AgentTask> {
    const task = this.require(id); this.assertControl(task, identity, "tasks.control_any", "recheck");
    if (options.allowNetwork && identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Загрузку пакетов из сети разрешает владелец.", {}, 403);
    const problem = this.recheckProblem(task);
    if (problem) throw new AgentOpsError("BAD_STATE", problem);
    this.assertGoalOpen(task);
    dropProofPlan(task);
    task.proof = options.allowNetwork ? { attempt: 0, at: this.iso(), from: task.spec.checks?.length ?? 0, criteria: [], labels: [], omitted: [], packages: [], prepAttempts: 0, allowNetwork: true } : undefined;
    task.pauseRequestedAt = undefined; task.nextAttemptAt = undefined; task.finishedAt = undefined; task.ownerReason = undefined; task.reviewPending = true; task.reviewsFrom = this.iso(); if (task.asked) task.asked.rounds = 0;
    await this.setState(task, "awaiting_verification", "Проверяю сохранённый результат заново. Исполнитель не запускается.", "recheck", { by: identity.id, allowNetwork: options.allowNetwork === true });
    this.kick(); return task;
  }

  /** The check stopped for a named technical reason: the result and the executor's quota stay untouched. */
  private async holdProof(task: AgentTask, code: ProofObstacleCode, text: string, action?: "recheck" | "allow_network"): Promise<void> {
    task.proof ??= { attempt: task.attempts.at(-1)?.n ?? 0, at: this.iso(), from: task.spec.checks?.length ?? 0, criteria: [], labels: [], omitted: [], packages: [], prepAttempts: 0 };
    task.proof.obstacle = { code, text: text.slice(0, 1500), ...(action ? { action } : {}), at: this.iso() };
    task.nextStep = text.slice(0, 1500);
    task.nextAttemptAt = undefined;
    // reviewPending stays: resuming continues the check and can never start the executor again.
    await this.setState(task, "paused", `${PROOF_OBSTACLE_LABELS[code]}. ${text}`.slice(0, 3000), "verification_obstacle", { code });
  }

  /**
   * D-35: the judge reads every round afresh, so with more files shown it doubted what it had confirmed a minute ago and
   * the task never ended (24.12.2026: 7 of 7 over three rounds, never at once). What it confirmed about this exact result
   * stays confirmed while the files are the same. A defect it names always wins and erases the earlier confirmation.
   */
  private async rememberConfirmed(task: AgentTask, verdicts: import("./types").CriterionVerdict[]): Promise<import("./types").CriterionVerdict[]> {
    const mark = await resultMark(task), attempt = task.attempts.at(-1)?.n ?? 0;
    if (!mark) { task.confirmedByJudge = undefined; return verdicts; }
    const old = task.confirmedByJudge?.mark === mark && task.confirmedByJudge.attempt === attempt ? task.confirmedByJudge.criteria : {}, kept: Record<string, string> = {};
    let carried = false;
    const merged = verdicts.map(verdict => {
      if (verdict.status === "confirmed") { kept[verdict.criterionId] = verdict.reason.slice(0, 1000); return verdict; }
      const earlier = old[verdict.criterionId];
      if (!earlier || verdict.status !== "unverifiable" || verdict.needs === "executor" || verdict.needs === "live") return verdict;
      kept[verdict.criterionId] = earlier; carried = true;
      return { criterionId: verdict.criterionId, evidenceIds: verdict.evidenceIds, status: "confirmed" as const, reason: `Подтверждено судьёй раньше на этих же файлах: ${earlier}` };
    });
    task.confirmedByJudge = { attempt, mark, criteria: kept };
    return carried ? merged : verdicts;
  }

  /**
   * D-34: the judge asked to see files or tests. Everything asked is kept for the next plan; when nothing else is wrong,
   * the same result is checked again with it and the executor is not started. At most two such rounds per attempt.
   */
  private async showToJudge(task: AgentTask, show: { files?: string[]; tests?: string[] } | undefined, unconfirmed: Array<{ status: string; needs?: string }>): Promise<boolean> {
    // The submitter's own checks are no reason to refuse: extendGivenProof adds what the judge asked for (26.12.2026).
    if (!show || !task.workdir || task.spec.foreman || !task.proof?.criteria.length && !task.contract!.criteria.some(c => c.review === "model" && c.checkIndexes?.length)) return false;
    const attempt = task.attempts.at(-1)?.n ?? 0, old = task.asked ?? { files: [], tests: [], missing: [], attempt, rounds: 0 };
    const clean = (list: string[] | undefined, seen: string[]) => [...new Set((list ?? []).map(name => name.trim()).filter(name => name && name.length < 300 && !seen.includes(name)))].slice(0, 8);
    const files = clean(show.files, old.files), tests = clean(show.tests, old.tests), rounds = old.attempt === attempt ? old.rounds : 0;
    if (!files.length && !tests.length) return false;
    // The newest requests stay: an old one was either shown already or no longer matters.
    task.asked = { files: [...old.files, ...files].slice(-10), tests: [...old.tests, ...tests].slice(-10), missing: old.missing, attempt, rounds };
    const onlyShow = unconfirmed.some(item => item.needs === "show") && unconfirmed.every(item => item.needs === "show" || item.needs === "live" || !item.needs && item.status === "unverifiable");
    if (rounds >= 2 && onlyShow) {
      task.reviewPending = true;
      await this.holdProof(task, "insufficient_evidence", `Судья дважды посмотрел показанное и просит ещё: ${[...files, ...tests].join(", ")}. Ошибок он не назвал, поэтому исполнителя не запускаю. Повторная проверка покажет и это.`, "recheck");
      return true;
    }
    if (rounds >= 2 || !unconfirmed.some(item => item.needs === "show") || !unconfirmed.every(item => item.needs === "show" || item.needs === "live" || !item.needs && item.status === "unverifiable")) return false; // No mark: the judge confirmed it with a wrong citation, and the next round settles that.
    task.asked.rounds = rounds + 1;
    dropProofPlan(task); task.reviewPending = true; task.nextAttemptAt = undefined;
    await this.setState(task, "awaiting_verification", `Судья попросил показать: ${[...files, ...tests].join(", ")}. Собираю и проверяю снова, исполнитель не запускается.`.slice(0, 1500), "judge_asked", { files, tests, round: rounds + 1 });
    return true;
  }

  /** Builds the plan for unmapped criteria from the actual result. Returns false when the check stopped. */
  private async planOwnProof(task: AgentTask): Promise<boolean> {
    const attempt = task.attempts.at(-1)?.n ?? 0, kept = task.proof;
    if (kept && kept.attempt !== attempt) dropProofPlan(task);
    const open = unplannedCriteria(task);
    if (!open.length) { await this.extendGivenProof(task); return true; }
    const from = task.spec.checks?.length ?? 0, plan = await planProof(task, 28 - from);
    task.proof = { attempt, at: this.iso(), from, criteria: open.map(c => c.id), labels: plan.labels, omitted: plan.omitted, packages: plan.packages, prepAttempts: 0, allowNetwork: kept?.allowNetwork };
    if (!plan.checks.length) {
      task.proof.criteria = [];
      // An automatic task still has its own ladder for an empty attempt; only the owner's manual dispatch stops here.
      if (task.spec.dispatch !== "manual") { task.proof = undefined; return true; }
      await this.holdProof(task, "no_result", "Последняя попытка завершилась, но изменённых файлов нет. Проверять нечего: причина в отчёте исполнителя.");
      // D-31: an empty attempt is returned to the same executor as well, at most twice in a row.
      const empty = task.attempts.slice(task.attempts.map(item => Boolean(item.changedFiles?.length)).lastIndexOf(true) + 1).length - 1;
      task.reviewPending = false; task.nextStep = "Прошлая попытка не оставила изменённых файлов. Выполни работу в рабочей папке; если это невозможно, назови в отчёте точную причину.";
      const stop = await this.continueManual(task, "Прошлая попытка не оставила изменённых файлов.", { sameDefect: empty });
      if (stop) { task.reviewPending = true; await this.holdProof(task, "no_result", `Изменённых файлов нет. Проверять нечего: причина в отчёте исполнителя. Дальше сама не продолжаю: ${stop}.`); }
      return false;
    }
    task.spec.checks = [...(task.spec.checks ?? []), ...plan.checks];
    const indexes = plan.checks.map((_, index) => from + index);
    for (const criterion of open) criterion.checkIndexes = indexes;
    for (const criterion of task.spec.criteria ?? []) if (task.proof.criteria.includes(criterion.id)) criterion.checkIndexes = indexes;
    task.contract!.revision += 1;
    await this.persist(task, "proof_planned", `Приёмщик сам составил план проверки: ${plan.labels.join("; ")}.`, { checks: plan.checks.length, omitted: plan.omitted });
    await this.extendGivenProof(task);
    return true;
  }

  /**
   * Criteria that came with their own checks: a long file is read to the end in parts, and what the judge asked for is
   * added. The submitter's checks stay first and unchanged; dropProofPlan restores the original indexes.
   */
  private async extendGivenProof(task: AgentTask): Promise<void> {
    const attempt = task.attempts.at(-1)?.n ?? 0;
    if (task.spec.foreman || !task.workdir || task.proof?.extended) return;
    const planned = new Set(task.proof?.criteria ?? []), given = task.contract!.criteria.filter(c => c.review === "model" && c.checkIndexes?.length && !planned.has(c.id));
    if (!given.length) return;
    const checks = [...(task.spec.checks ?? [])], from = checks.length, added = new Map<string, number[]>(), labels: string[] = [];
    const attach = (criterion: string, indexes: number[]) => added.set(criterion, [...(added.get(criterion) ?? []), ...indexes]);
    for (const file of await longFileProof(task)) {
      const readers = given.filter(c => c.checkIndexes!.some(index => { const check = checks[index]; return check?.type === "file_content" && check.path === file.path; }));
      if (!readers.length) continue;
      const indexes = file.checks.map((_, index) => checks.length + index);
      checks.push(...file.checks); labels.push(`${file.path} целиком, частей: ${file.checks.length}`);
      for (const criterion of readers) attach(criterion.id, indexes);
    }
    let packages: string[] = [];
    if (task.asked && !planned.size) {
      const asked = await askedProof(task), indexes = asked.checks.slice(0, 22).map((_, index) => checks.length + index);
      task.asked.missing = asked.missing; packages = asked.packages;
      checks.push(...asked.checks.slice(0, 22)); labels.push(...asked.labels);
      if (indexes.length) for (const criterion of given) attach(criterion.id, indexes);
    }
    if (checks.length === from) return;
    task.proof ??= { attempt, at: this.iso(), from, criteria: [], labels: [], omitted: [], packages: [], prepAttempts: 0 };
    if (!task.proof.criteria.length) { task.proof.from = from; task.proof.attempt = attempt; }
    task.proof.extended = Object.fromEntries(given.filter(c => added.has(c.id)).map(c => [c.id, [...c.checkIndexes!]]));
    task.proof.labels.push(...labels); task.proof.packages = [...new Set([...task.proof.packages, ...packages])];
    task.spec.checks = checks;
    for (const criterion of [...task.contract!.criteria, ...(task.spec.criteria ?? [])]) if (task.proof.extended[criterion.id]) criterion.checkIndexes = [...task.proof.extended[criterion.id]!, ...added.get(criterion.id)!];
    task.contract!.revision += 1;
    await this.persist(task, "proof_extended", `Приёмщик дополнил проверки поручения: ${labels.join("; ")}.`.slice(0, 1500), { checks: checks.length - from });
  }

  /** Peaks only, saved with the next change of the task: a sample is not worth a write of its own. */
  recordLoad(sample: ActivitySample): void {
    for (const id of this.running.keys()) {
      const attempt = this.get(id)?.attempts.at(-1), load = attempt?.pid && !attempt.endedAt ? loadOf(sample, attempt.pid) : undefined;
      if (!attempt || !load) continue;
      const old = attempt.load, peak = (key: keyof typeof load) => Math.max(old?.[key] ?? 0, load[key]);
      attempt.load = { ramMiB: peak("ramMiB"), vramMiB: peak("vramMiB"), gpuPercent: peak("gpuPercent"), cpuPercent: peak("cpuPercent"), samples: (old?.samples ?? 0) + 1 };
    }
  }

  /**
   * The owner's own words added to the task: the next executor reads them, the contract keeps the previous version.
   * Criteria, rights and budget stay as they are; a paused task stays paused and nothing starts because of the words.
   */
  async clarify(id: string, identity: AgentIdentity, words: unknown): Promise<AgentTask> {
    const task = this.require(id), text = typeof words === "string" ? words.trim() : "";
    if (!text || text.length > 6000) throw new AgentOpsError("BAD_REQUEST", "Уточнение: непустой текст до 6000 символов.", {}, 400);
    if (TERMINAL_STATES.has(task.state)) throw new AgentOpsError("BAD_STATE", "Поручение завершено. Принятый результат можно вернуть на доработку.", {}, 409);
    if (this.running.has(id) || this.verifying.has(id) || this.watching.has(id)) throw new AgentOpsError("STILL_RUNNING", "Исполнитель сейчас работает и уточнения не увидит. Поставь поручение на паузу и повтори.", {}, 409);
    if (activeDispatch(task)) throw new AgentOpsError("STILL_RUNNING", "Поручение уже передано исполнителю. Отзови передачу и повтори.", {}, 409);
    const addition = `Уточнение владельца от ${new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", dateStyle: "short", timeStyle: "short" }).format(this.now())} МСК:\n${text}`;
    const prompt = task.handoff?.prompts.at(-1)?.text;
    if (prompt && prompt.length + addition.length + 2 > HANDOFF_PROMPT_MAX) throw new AgentOpsError("BAD_REQUEST", "Вместе с уточнением текст поручения слишком длинный.", {}, 400);
    const paused = task.state === "paused", requested = task.pauseRequestedAt;
    if (paused) task.pauseRequestedAt ??= this.iso();
    try { await this.amend(id, identity, { goal: `${task.spec.goal}\n\n${addition}` }, `уточнение владельца: ${text.slice(0, 200)}`); }
    finally { task.pauseRequestedAt = requested; }
    if (prompt) this.pushPromptVersion(task, `${prompt}\n\n${addition}`, identity.id, "owner_edit");
    await this.persist(task, "owner_clarified", "Владелец уточнил поручение. Уточнение увидит следующий исполнитель.");
    return task;
  }

  async amend(id: string, identity: AgentIdentity, patch: Partial<TaskSpec>, note: string): Promise<AgentTask> {
    const task = this.require(id); this.assertControl(task, identity);
    if (identity.taskId === task.id || identity.id.startsWith("acceptor:")) throw new AgentOpsError("EXECUTOR_CANNOT_AMEND", "Исполнитель и Приёмщик не могут менять требования поручителя.", {}, 403);
    if (task.cancelRequestedAt || task.state === "cancelled") throw new AgentOpsError("BAD_STATE", "Отменённое поручение нельзя возобновить уточнением; создайте новое.");
    if (this.running.has(id) || this.verifying.has(id) || this.watching.has(id)) throw new AgentOpsError("STILL_RUNNING", "Изменения контракта вносятся между этапами.");
    this.assertGoalOpen(task);
    if (!note?.trim()) throw new AgentOpsError("BAD_SPEC", "Нужна причина уточнения контракта.");
    // Scope and authority cannot grow through an amendment; submit a new task instead.
    const allowed = new Set(["goal", "expectedResult", "acceptance", "criteria", "checks"]);
    if (Object.keys(patch).some(key => !allowed.has(key))) throw new AgentOpsError("BAD_SPEC", "Уточнение может менять только требования и проверки; полномочия неизменны.");
    dropProofPlan(task);
    const previous = structuredClone(task.spec), next = normalizeSpec({ ...task.spec, ...patch });
    const contract = contractFor(next); contract.originalGoal = task.contract!.originalGoal; contract.revision = task.contract!.revision + 1;
    contract.amendments = [...task.contract!.amendments, { at: this.iso(), by: identity.id, note, previous }];
    task.spec = next; task.contract = contract; task.reviewPending = task.attempts.length > 0;
    task.finishedAt = undefined; task.nextAttemptAt = undefined;
    await this.setState(task, task.pauseRequestedAt || (task.spec.dispatch === "manual" && !task.attempts.length) ? "paused" : task.attempts.length ? "awaiting_verification" : "queued", `Контракт уточнён (${identity.id}): ${note}`, "contract_amended"); this.kick(); return task;
  }

  /** Write-ahead external-effect receipt. A duplicate reservation never grants execution. */
  async toolEffect(taskId: string, tool: string, key: string, action: "begin" | "reconcile" | "refused", reason?: string) {
    const task = this.require(taskId);
    if (task.agentId !== "app:buzha" || task.spec.actor !== "buzha" || !task.spec.tools?.includes(tool) || !task.executor?.startsWith("buzha_") || !BUZHA_EFFECT_KEY.test(key)) throw new AgentOpsError("BAD_EFFECT", "Действие должно принадлежать действующему инструментальному исполнителю.");
    let record = task.effects?.find(effect => effect.key === key);
    if (action === "begin" && (!record || record.state === "pending")) {
      if (task.effects?.some(effect => ["started", "unknown"].includes(effect.state))) throw new AgentOpsError("UNKNOWN_EFFECT", "Есть внешнее действие с неизвестным исходом. Сначала независимая сверка; новые действия не запускаются.");
    }
    if (action === "begin" && !record) {
      record = { key, description: `Доставка разрешённого действия ${tool}; публикация или отправка требуют отдельной независимой приёмки.`, check: { type: "tool_used", tool, effectKey: key }, state: "pending" };
      (task.effects ??= []).push(record);
    }
    if (!record) throw new AgentOpsError("BAD_EFFECT", "Нет резервации инструмента.");
    const receipt = task.attempts.flatMap(attempt => attempt.toolCalls ?? []).find(call => call.tool === tool && call.effectKey === key && call.ok);
    // A delayed refusal cannot invalidate a successful tool call or reopen a final decision.
    if (action === "refused") {
      if (record.state === "confirmed" || record.state === "refused") {
        return { execute: false, state: record.state, result: receipt?.result };
      }
      if (receipt) action = "reconcile";
    }
    // The bridge proved nothing left for the page (its pre-action read failed): release the reservation so the same
    // action may run after a fresh read. Any other refusal stays final for this key.
    if (action === "refused" && /Browser action not dispatched/.test(reason ?? "")) { record.state = "pending"; record.detail = `Не отправлено: ${reason}`.slice(0, 500); record.checkedAt = this.iso(); await this.persist(task, "effect_not_dispatched", record.detail); return { execute: false, state: record.state }; }
    if (action === "refused") { record.state = "refused"; record.detail = `SnarkBridge отказал до исполнения: ${reason}`; record.checkedAt = this.iso(); await this.persist(task, "effect_refused", record.detail); return { execute: false, state: record.state }; }
    const result = await this.effect(taskId, this.deps.registry.app("buzha", "Бужа"), key, action);
    return { execute: result.execute, state: result.effect.state, result: receipt?.result };
  }

  async effect(id: string, identity: AgentIdentity, key: string, action: "begin" | "reconcile" | "not_performed", note?: string): Promise<{ execute: boolean; effect: NonNullable<AgentTask["effects"]>[number] }> {
    const task = this.require(id);
    if (identity.taskId !== id) this.assertControl(task, identity);
    const effect = task.effects?.find(item => item.key === key);
    if (!effect) throw new AgentOpsError("BAD_EFFECT", "Действие не разрешено контрактом.");
    if (action === "not_performed") {
      if (identity.kind !== "owner" || !note?.trim()) throw new AgentOpsError("OWNER_ONLY", "Для разрешения повтора нужен владелец и явное основание, что действие не выполнено.", {}, 403);
      effect.state = "pending"; effect.detail = note; await this.persist(task, "effect_reconciled", `${key}: владелец подтвердил отсутствие действия: ${note}`);
      return { execute: false, effect };
    }
    if (action === "reconcile") { await this.reconcileEffects(task); return { execute: false, effect }; }
    // This method has no await before changing state: two reservations cannot both win.
    if (task.state !== "running" || task.cancelRequestedAt || task.pauseRequestedAt || effect.state !== "pending") return { execute: false, effect };
    // Keep a distinct record for this reservation. An older write must never release a newer one.
    const reserved: typeof effect = { ...effect, state: "started", startedAt: this.iso(), attempt: task.attempts.at(-1)?.n };
    task.effects![task.effects!.indexOf(effect)] = reserved;
    await this.persist(task, "effect_reserved", `Перед внешним действием сохранена резервация ${key}.`);
    const current = task.effects?.find(item => item.key === key);
    if (current !== reserved || reserved.state !== "started") return { execute: false, effect: current ?? reserved };
    if (task.state !== "running" || task.cancelRequestedAt || task.pauseRequestedAt || task.attempts.at(-1)?.n !== reserved.attempt) {
      // No permission was handed out. Do not strand a paused task with an unknown outcome.
      reserved.state = "pending";
      reserved.startedAt = undefined;
      reserved.attempt = undefined;
      reserved.detail = "Состояние поручения изменилось до выдачи разрешения. Действие не отправлено.";
      await this.persist(task, "effect_not_dispatched", `${key}: ${reserved.detail}`);
      return { execute: false, effect: reserved };
    }
    return { execute: true, effect: reserved };
  }

  private async reconcileEffects(task: AgentTask): Promise<boolean> {
    for (const effect of task.effects ?? []) {
      if (effect.state === "pending" || effect.state === "refused") continue;
      const result = await this.check(task, effect.check), before = effect.state;
      // A new check of the same receipt is not new work. Older files have only checkedAt.
      const checkedAt = this.iso();
      const confirmedAt = effect.state === "confirmed" ? effect.confirmedAt ?? effect.checkedAt : undefined;
      effect.confirmedAt = result.ok ? confirmedAt ?? checkedAt : undefined;
      effect.checkedAt = checkedAt; effect.detail = result.detail;
      effect.state = result.ok ? "confirmed" : notExecuted(task, effect) ? "refused" : "unknown";
      if (effect.state === "refused") effect.detail = `Действие не выполнено: попытка ${effect.attempt} завершилась штатно, сервер не записал успешного вызова. ${result.detail}`;
      // Whether an outside action may be repeated is decided here, so the journal says what was found and what follows.
      if (effect.state !== before) await this.event(task, "effect_checked", `Внешнее действие «${effect.description || effect.key}»: ${effect.state === "confirmed" ? "подтверждено проверкой, повторять не буду" : effect.state === "refused" ? "не состоялось" : "исход неизвестен, повтор запрещён до выяснения"}. ${result.detail}`.slice(0, 800), { key: effect.key, from: before, to: effect.state });
    }
    await this.deps.store.saveTask(task);
    return !(task.effects ?? []).some(effect => effect.state === "unknown" || effect.state === "started");
  }

  /** For the Workshop's «Остановить все задачи»: only tasks SnarkRoute manages, never the owner's own processes. */
  async cancelAllManaged(identity: AgentIdentity): Promise<Array<{ id: string; ok: boolean; error?: string }>> {
    const results = [];
    for (const task of this.list({ limit: 10_000 }).filter(item => !TERMINAL_STATES.has(item.state))) {
      try { await this.cancel(task.id, identity, "Остановить все задачи"); results.push({ id: task.id, ok: true }); }
      catch (error) { results.push({ id: task.id, ok: false, error: error instanceof Error ? error.message : String(error) }); }
    }
    return results;
  }

  /** A human or the submitting agent decides what an unknown or blocked outcome was. */
  resolve(id: string, identity: AgentIdentity, action: "requeue" | "continue" | "mark_failed" | "mark_verified", note?: string, decision?: { id: string; discussionUrl: string }): Promise<AgentTask> {
    if (!decision) return this.resolveOnce(id, identity, action, note);
    const operation = (this.decisionWrites.get(id) ?? Promise.resolve()).catch(() => undefined).then(() => this.resolveOnce(id, identity, action, note, decision));
    this.decisionWrites.set(id, operation);
    void operation.finally(() => { if (this.decisionWrites.get(id) === operation) this.decisionWrites.delete(id); }).catch(() => undefined);
    return operation;
  }

  private async resolveOnce(id: string, identity: AgentIdentity, action: "requeue" | "continue" | "mark_failed" | "mark_verified", note?: string, decision?: { id: string; discussionUrl: string }): Promise<AgentTask> {
    const task = this.require(id);
    this.assertControl(task, identity, "tasks.resolve_any", `resolve:${action}`);
    if (decision) {
      if (action !== "continue" || !/^decision-[a-f0-9]{24}$/.test(decision.id) || !decision.discussionUrl.startsWith("/api/agent-ops/secretary/discussions/")) throw new AgentOpsError("BAD_REQUEST", "Некорректная квитанция решения.", {}, 400);
      const receipt = task.ownerDecisions?.find(item => item.id === decision.id);
      if (receipt) {
        if (receipt.answer !== note || receipt.by !== identity.id) throw new AgentOpsError("DECISION_CONFLICT", "Это решение уже передано с другим содержимым.", {}, 409);
        await this.deps.store.saveTask(task); this.kick();
        return task;
      }
    }
    if (!["requeue", "continue", "mark_failed", "mark_verified"].includes(action)) throw new AgentOpsError("BAD_REQUEST", "Неизвестное действие.");
    const liveLeft = task.state === "paused" && task.proof?.obstacle?.code === "needs_live" && action === "mark_verified";
    if (!liveLeft && !["unknown_outcome", "blocked", "failed", "awaiting_verification"].includes(task.state)) throw new AgentOpsError("BAD_STATE", `Задача в состоянии ${task.state}; решение не требуется.`);
    if (this.watching.has(id)) throw new AgentOpsError("STILL_RUNNING", "Процесс исполнителя ещё работает; дождитесь его завершения или отмените задачу.");
    if (this.verifying.has(id)) throw new AgentOpsError("STILL_RUNNING", "Приёмщик ещё проверяет результат.");
    if (action === "mark_verified") {
      if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Подтвердить результат без проверок может только владелец.", {}, 403);
      if (!note?.trim()) throw new AgentOpsError("BAD_REQUEST", "Нужно основание независимой проверки владельцем.");
      const evidence = task.contract!.criteria.map(c => ({ id: randomUUID(), criterionId: c.id, attempt: task.attempts.at(-1)?.n ?? 0, revision: task.contract!.revision, checkIndex: -1, source: `owner:${identity.id}`, observedAt: this.iso(), independent: true as const, ok: true, detail: note, digest: createHash("sha256").update(note).digest("hex") }));
      (task.evidence ??= []).push(...evidence);
      await this.saveReview(task, makeReview(task, evidence.map(e => ({ criterionId: e.criterionId, status: "confirmed", evidenceIds: [e.id], reason: `Независимое подтверждение владельцем: ${note}` })), "accept", `Подтверждено владельцем: ${note}`, "Задача принята владельцем.", this.iso()));
      task.reviewPending = false; if (task.proof) task.proof.obstacle = undefined;
      const ownerReviewId = task.reviews?.at(-1)?.id;
      if (ownerReviewId) (task.ownerReviewHistory ??= []).push({ reviewId: ownerReviewId, at: this.iso(), by: identity.id, decision: "accept", note });
      await this.finish(task, "verified", `Подтверждено владельцем${note ? `: ${note}` : ""}.`);
    } else if (action === "mark_failed") {
      await this.finish(task, "failed", `Отмечено как ошибка (${actorOf(identity)})${note ? `: ${note}` : ""}.`);
    } else {
      this.assertGoalOpen(task);
      if (!(await this.reconcileEffects(task))) throw new AgentOpsError("UNKNOWN_EFFECT", "Исход внешнего действия неизвестен. Сначала восстановите его состояние через журнал действий.");
      this.assertGoalOpen(task); // A goal may close while effect receipts are reconciled.
      if (task.callerExecution || isLegacyChatgptBrowserTask(task)) {
        throw new AgentOpsError("CALLER_TASK", "Поручение закреплено за вызвавшим его клиентом. Диспетчер не назначает ему исполнителя.");
      }
      // The queue asked «выберите другого исполнителя»: the owner's words are that choice, not a note beside the old one.
      const open = activeDispatch(task);
      const queued = action === "continue" && task.spec.dispatch === "manual" && open?.state === "scheduled" && open.attemptN === undefined ? open : undefined;
      const named = queued && identity.kind === "owner" ? namedExecutor(note) : undefined;
      const target = queued && named && (named.executor !== queued.executor || named.model && named.model !== queued.model)
        ? await this.deps.chooseManualDispatch?.(named, task.handoff!.dispatches.filter(item => item.executor === named.executor).at(-1)?.model) : undefined;
      if (queued && (activeDispatch(task) !== queued || queued.attemptN !== undefined || queued.state !== "scheduled" || task.cancelRequestedAt)) throw new AgentOpsError("BAD_STATE", "Пока решение передавалось, отправка изменилась. Обнови карточку.", {}, 409);
      // No await between this receipt and setState's task mutation/save; both reach the same task.json.
      if (decision) (task.ownerDecisions ??= []).push({ id: decision.id, by: identity.id, at: this.iso(), discussionUrl: decision.discussionUrl, answer: note ?? "" });
      if (action === "continue") task.spec.onPartial = "continue";
      if(note?.trim())task.nextStep=`Уточнение поручителя (${identity.id}): ${note.trim()}${task.nextStep?`\nПредыдущий следующий шаг и незавершённые требования: ${task.nextStep}`:""}`;
      if (action === "requeue") task.excludedExecutors = {};
      this.deps.locks.releaseOwner(task.id);
      if (queued) {
        // A fresh two-hour patience after every answer: the old counter blocked the task again in the same second.
        queued.waitingSince = undefined; task.ownerReason = undefined; task.nextAttemptAt = undefined; task.reviewPending = false;
        const next = target ? { ...queued, id: randomUUID(), requestKey: `answer:${decision?.id ?? randomUUID()}`, by: identity.id, requestedAt: this.iso(), executor: target.executor, model: target.model, effort: target.effort, auto: undefined, state: "scheduled" as const } : queued;
        if (target) {
          queued.state = "withdrawn"; queued.endedAt = this.iso(); queued.reason = `Владелец выбрал ${target.executor} · ${target.model}.`;
          task.handoff!.dispatches.push(next); task.spec.executor = target.executor; delete task.excludedExecutors[target.executor];
          task.strategy = `manual-${task.handoff!.dispatches.length}`; task.strategyStartAttempt = task.attempts.at(-1)?.n ?? 0;
        }
        await this.setState(task, "paused", `В очереди: ${next.executor} · ${next.model}. ${target ? `Исполнитель сменён по ответу владельца (был ${queued.executor} · ${queued.model}).` : "Ответ владельца записан, жду исполнителя дальше."}${note?.trim() ? ` Ответ: ${note.trim()}` : ""}`.slice(0, 3000), "resolved", { dispatchId: next.id, executor: next.executor, model: next.model });
        this.kick();
        return task;
      }
      const chosen = task.handoff?.dispatches.at(-1);
      if (task.spec.dispatch === "manual" && action === "continue" && chosen && chosen.attemptN !== undefined) {
        // The answer goes to the executor the owner had chosen. The old dispatch is over, even if a restart left it open.
        if (activeDispatch(task)) { chosen.state = "finished"; chosen.endedAt ??= task.attempts.at(-1)?.endedAt ?? this.iso(); }
        chosen.stopped = undefined; task.ownerReason = undefined; task.reviewPending = false;
        const stop = await this.continueManual(task, `Ответ владельца: ${note?.trim() ?? "продолжай"}`.slice(0, 1200));
        if (stop) await this.holdManual(task, `Ответ владельца записан. Сама не продолжаю: ${stop}.`);
        return task;
      }
      await this.setState(task, "queued", `Возвращена в очередь (${identity.id})${note ? `: ${note}` : ""}.`, "resolved");
      this.kick();
    }
    return task;
  }

  async verify(id: string, identity: AgentIdentity): Promise<AgentTask> {
    const task = this.require(id);
    this.assertControl(task, identity);
    if (task.state === "verified" && task.spec.foreman) { await this.auditForeman(task, true); this.kick(); return task; }
    if (!["awaiting_verification", "failed", "unknown_outcome", "blocked"].includes(task.state) || !task.attempts.length) throw new AgentOpsError("BAD_STATE", "Проверять нечего: задача ещё не выполнена.");
    if (this.watching.has(id)) throw new AgentOpsError("STILL_RUNNING", "Процесс исполнителя ещё работает.");
    await this.runVerification(task);
    return task;
  }

  /** Turn an accepted standalone result's explicit answer.md question into the durable owner-question state. */
  async askAcceptedOwnerQuestion(task: AgentTask, ownerReason: OwnerReason, question: string, source: string): Promise<boolean> {
    if (task.spec.goalId || task.state !== "verified" || task.ownerQuestionSource === source) return false;
    task.ownerQuestionSource = source;
    // The answer opens the next stage of accepted work: the attempts of the finished one are not counted against it.
    task.strategyStartAttempt = task.attempts.at(-1)?.n ?? task.strategyStartAttempt;
    task.finishedAt = undefined;
    await this.block(task, ownerReason, question, "accepted_owner_question");
    return true;
  }

  /** Foreman's external CLI writes ONLY through this service and the caller's real identity. */
  async foremanAction(identity: AgentIdentity, input: { action: "comment" | "rank" | "priority" | "accept"; ids: string[]; text?: string; priority?: number; requestKey?: string }): Promise<void> {
    if (!input || !["comment", "rank", "priority", "accept"].includes(input.action) || input.requestKey && (typeof input.requestKey !== "string" || input.requestKey.length > 200)) throw new AgentOpsError("BAD_REQUEST", "Некорректное действие Foreman.", {}, 400);
    if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 100 || new Set(input.ids).size !== input.ids.length || input.ids.some(id => typeof id !== "string")) throw new AgentOpsError("BAD_REQUEST", "Нужны уникальные id задач.", {}, 400);
    const tasks = input.ids.map(id => this.requireReadable(id, identity));
    for (const task of tasks) this.assertControl(task, identity);
    if (["comment", "accept"].includes(input.action) && (typeof input.text !== "string" || !input.text.trim() || input.text.length > 4000)) throw new AgentOpsError("BAD_REQUEST", "Нужен текст до 4000 символов.", {}, 400);
    if (input.action === "priority" && (!Number.isInteger(input.priority) || input.priority! < 0 || input.priority! > identity.policy.maxPriority)) throw new AgentOpsError("BAD_REQUEST", "Приоритет вне полномочий.", {}, 400);
    if (input.action === "accept" && (identity.kind !== "owner" || tasks.some(t => t.state !== "verified" || !t.reviews?.at(-1)?.id || t.spec.foreman && t.foreman?.status !== "current"))) throw new AgentOpsError("OWNER_ONLY", "Пользователь принимает только независимо проверенный результат.", {}, 403);
    for (const [index, task] of tasks.entries()) {
      task.foreman ??= { status: task.state === "verified" ? "current" : "unknown", checkedAt: this.iso(), nextCheckAt: this.iso(), regressions: 0 };
      const actionKey = input.requestKey ? `${identity.id}:${input.action}:${input.requestKey}${input.action === "accept" ? `:${task.reviews?.at(-1)?.id}` : ""}` : undefined;
      if (actionKey && task.foreman.actionKeys?.includes(actionKey)) { await this.deps.store.saveTask(task); continue; }
      if (actionKey) task.foreman.actionKeys = [...(task.foreman.actionKeys ?? []), actionKey].slice(-200);
      if (input.action === "comment") (task.foreman.comments ??= []).push({ ts: this.iso(), by: identity.id, text: input.text!.trim() });
      if (input.action === "accept") task.foreman.ownerAcceptance = { at: this.iso(), by: identity.id, quote: input.text!.trim(), reviewId: task.reviews!.at(-1)!.id };
      if (input.action === "priority" || input.action === "rank") task.priority = input.action === "priority" ? input.priority! : Math.max(0, identity.policy.maxPriority - index);
      await this.persist(task, `foreman_${input.action}`, `Foreman ${input.action}: ${identity.id}`, { text: input.text, priority: task.priority });
    }
  }

  /** One bounded pass in the existing scheduler. No second timer, registry or notification loop. */
  private async auditForeman(task: AgentTask, force = false): Promise<void> {
    if (!task.spec.foreman || task.state !== "verified" || this.verifying.has(task.id) || task.cancelRequestedAt || task.pauseRequestedAt
      || !force && task.foreman?.nextCheckAt && Date.parse(task.foreman.nextCheckAt) > this.now()) return;
    const controller = new AbortController(); this.verifying.set(task.id, controller);
    const timer = setTimeout(() => controller.abort(), 120000);
    let lease: Lease | undefined;
    task.foreman ??= { status: "unknown", checkedAt: this.iso(), nextCheckAt: this.iso(), regressions: 0 };
    task.foreman.nextCheckAt = new Date(this.now() + (task.spec.foreman.regressionIntervalMs ?? 60000)).toISOString();
    const lock = this.deps.locks.tryAcquire(task.workdir ? [workspaceLockKey(task.workdir)] : [], { taskId: task.id, agentId: `foreman:${task.id}` });
    try {
      if (!lock.ok) return;
      const admission = await this.deps.dispatcher.acquire({ class: "light", cpuSlots: 1, ramMiB: 256, holder: task.id, agentId: `foreman:${task.id}`, origin: "agent", purpose: `Foreman · ${task.id}`, ttlMs: 180000 });
      if (!admission.granted) return;
      lease = admission.lease;
      const before = await proofSnapshot(task), results = [];
      for (const check of task.spec.checks ?? []) results.push(await this.check(task, check, controller.signal));
      if (controller.signal.aborted) return;
      const after = await proofSnapshot(task), fingerprint = proofFingerprint(after, results);
      const unknown = results.some(r => !r.ok && r.detail.startsWith("unknown:"));
      const failed = results.some(r => !r.ok && !r.detail.startsWith("unknown:"));
      if (failed || unknown || fingerprint !== task.foreman.fingerprint || JSON.stringify(before) !== JSON.stringify(after)) {
        if (task.result) task.result.checks = results;
        task.foreman.status = failed ? "regressed" : unknown ? "unknown" : "stale";
        task.foreman.regressions += failed ? 1 : 0;
        // Revoke the green state synchronously before the first persistence await.
        task.state = "awaiting_verification"; task.finishedAt = undefined; task.reviewPending = true; task.nextAttemptAt = this.iso();
        const evidence = evidenceFor(task, results, this.iso()); (task.evidence ??= []).push(...evidence);
        const reason = `Foreman ${task.foreman.status}: ${failed ? "ранее пройденная проверка не проходит" : unknown ? "проверка недоступна" : "изменились источники или доказательства; нужна свежая приёмка"}.`;
        await this.saveReview(task, makeReview(task, machineVerdicts(task, evidence, this.now()), "continue", reason, "Повторить независимую приёмку; история и критерии сохранены. Не повторять внешние действия.", this.iso()));
        await this.setState(task, "awaiting_verification", reason, "foreman_regression");
      }
      task.foreman.checkedAt = this.iso();
    } catch (error) {
      if (this.closed) return;
      task.foreman.status = "unknown"; task.reviewPending = true; task.nextAttemptAt = this.retryAt(task, 30000); task.finishedAt = undefined;
      await this.setState(task, "awaiting_verification", `Foreman: проверка недоступна: ${String(error)}`, "foreman_unknown");
    } finally {
      clearTimeout(timer); if (lease) this.deps.dispatcher.release(lease.id);
      if (lock.ok) this.deps.locks.releaseOwner(task.id);
      this.verifying.delete(task.id);
      if (!this.closed) await this.deps.store.saveTask(task);
    }
  }

  private assertControl(task: AgentTask, identity: AgentIdentity, scope: "tasks.control_any" | "tasks.resolve_any" = "tasks.control_any", action = "control"): void {
    if (identity.kind === "owner" || task.agentId === identity.id) return;
    if (identity.taskId && task.chain.agents.includes(identity.id)) return;
    if (identity.taskId && this.tasks.get(identity.taskId)?.chain.rootTaskId === task.chain.rootTaskId && task.chain.parentTaskId === identity.taskId) return;
    // D-24: the owner granted this MCP session the scope; the act is journaled under the grant.
    if (identity.grant?.scopes.includes(scope)) { this.deps.onGrantUse?.(identity.grant.id, action, task.id); return; }
    throw new AgentOpsError("NOT_OWNER", `Задачей ${task.id} управляет ${task.agentId}.`, {}, 403);
  }

  private require(id: string): AgentTask {
    const task = this.tasks.get(id);
    if (!task) throw new AgentOpsError("TASK_NOT_FOUND", `Задача ${id} не найдена.`, {}, 404);
    return task;
  }

  // ---------------------------------------------------------------- scheduler

  kick(): void {
    if (this.closed || this.deps.automaticProcessing === false) return;
    if (this.ticking) { this.again = true; return; }
    this.ticking = this.tick().catch(() => undefined).finally(() => {
      this.ticking = undefined;
      if (this.again) { this.again = false; this.kick(); }
    });
  }

  /** Resolves when the current scheduling pass (and any it queued) is over. Used by tests and the smoke script. */
  async settle(): Promise<void> {
    while (this.ticking) await this.ticking;
  }

  private async refreshProbes(force = false): Promise<void> {
    if (!force && this.now() - this.probedAt < PROBE_TTL_MS) return;
    this.probedAt = this.now();
    await Promise.all(this.deps.adapters.map(async adapter => {
      try {
        const probe = await adapter.probe(force);
        this.probes.set(adapter.id, probe);
        if (adapter.profile.costTier === "subscription") {
          this.deps.ledger.recordAuth(adapter.id, !probe.installed ? "not_installed" : probe.authenticated === false ? (adapter.id === "chatgpt_shift" ? "unknown" : "not_subscription") : "ok", probe.source, probe.detail);
        }
      } catch (error) {
        this.probes.set(adapter.id, { installed: false, authenticated: null, detail: error instanceof Error ? error.message : String(error), checkedAt: this.iso(), source: "probe-error" });
      }
    }));
    // 13.11.2026: the ChatGPT window reopened at 02:03, the probes saw it within a minute, but every task waiting
    // for an executor slept its 30-minute recheck. An executor that has just become usable wakes them now.
    const returned = this.deps.adapters.filter(adapter => {
      const probe = this.probes.get(adapter.id);
      const usable = Boolean(probe?.installed && probe.authenticated !== false && this.deps.ledger.availability(adapter.id, adapter.profile.costTier).usable);
      const was = this.usableExecutors.get(adapter.id);
      this.usableExecutors.set(adapter.id, usable);
      return usable && was === false;
    });
    if (returned.length) {
      let woken = 0;
      for (const task of this.tasks.values()) if ((task.state === "waiting_executor" || this.awaitingReviewer(task)) && task.nextAttemptAt && Date.parse(task.nextAttemptAt) > this.now()) { task.nextAttemptAt = undefined; woken += 1; }
      if (woken) this.kick();
    }
  }
  private awaitingReviewer(task: AgentTask): boolean {
    return task.state === "awaiting_verification" && !!task.reviewPending && task.waiting?.reason === "executor"
      && !task.cancelRequestedAt && !task.pauseRequestedAt && !this.verifying.has(task.id);
  }

  /** Whether each executor was usable at the last probe pass; a change to usable wakes waiting tasks. */
  private usableExecutors = new Map<string, boolean>();

  probeSnapshot(): Map<string, ExecutorProbe> { return new Map(this.probes); }

  /**
   * Routing preview in the queue's own order: its tier preference and the quota ledger's availability. 20.11.2026: the
   * preview ranked without them and showed the local model first while the queue would take a free cloud executor.
   */
  previewRoute(spec: TaskSpec, policy: Parameters<typeof rankExecutors>[0]["policy"]): RouteCandidate[] {
    return rankExecutors({ spec, policy, adapters: this.deps.adapters, probes: this.probes, preference: this.deps.preferredTier?.() ?? "local",
      availability: (id, tier) => this.deps.ledger.availability(id, tier) });
  }
  async refreshExecutorProbes(force = true): Promise<void> { await this.refreshProbes(force); }

  /** Reconsider policy waits immediately; never replay an active or uncertain execution. */
  async automationPolicyChanged(): Promise<void> {
    for (const task of this.tasks.values()) if ((WAITING_STATES.has(task.state) || this.awaitingReviewer(task)) && !this.running.has(task.id)) {
      task.nextAttemptAt = undefined;
      if (this.awaitingReviewer(task)) {
        await this.deps.store.saveTask(task);
        continue;
      }
      for (const [id, reason] of Object.entries(task.excludedExecutors)) if (/квот|резерв владельца|выключен.*владельц|лимит подписки/i.test(reason)) delete task.excludedExecutors[id];
      await this.deps.store.saveTask(task);
    }
    this.kick();
  }

  private async tick(): Promise<void> {
    await this.refreshProbes();
    await this.deps.dispatcher.expireStale();
    await this.reconcilePausedWorkspaceLocks();
    const mode = await this.deps.mode();
    if (this.lastMode && this.lastMode !== mode.mode) {
      for (const id of this.running.keys()) {
        const task = this.tasks.get(id);
        if (task) await this.event(task, "mode_changed", mode.mode === "owner_busy"
          ? `Режим «${mode.label}»: новые тяжёлые этапы не начинаются; текущий этап (${this.adapter(task.executor)?.profile.pause === "stage_boundary" ? "одна генерация" : "запуск CLI"}) завершится сам, сохранение состояния не обещается.`
          : `Режим изменён на «${mode.label}».`);
      }
    }
    this.lastMode = mode.mode;
    await this.watchQueue();
    for (const id of [...this.watching]) await this.checkWatched(id);
    if (this.held) return;
    if (!this.auditing) {
      const due = [...this.tasks.values()].find(t => t.spec.foreman && t.state === "verified" && !t.pauseRequestedAt && !t.cancelRequestedAt && !this.verifying.has(t.id) && (!t.foreman?.nextCheckAt || Date.parse(t.foreman.nextCheckAt) <= this.now()));
      if (due) this.auditing = this.auditForeman(due).catch(error => this.recoverVerificationError(due, error)).finally(() => { this.auditing = undefined; });
    }

    for (const task of this.tasks.values()) if (task.state === "awaiting_verification" && task.reviewPending && !task.pauseRequestedAt && !task.cancelRequestedAt && !this.verifying.has(task.id)
      && (!task.nextAttemptAt || Date.parse(task.nextAttemptAt) <= this.now())) void this.runVerification(task).catch(error => this.recoverVerificationError(task, error));

    await this.reapOrphans();
    const scheduled = [...this.tasks.values()].filter(task => ["paused", "queued"].includes(task.state) && !task.pauseRequestedAt && !task.callerExecution && !isLegacyChatgptBrowserTask(task) && !this.running.has(task.id))
      .map(task => ({ task, dispatch: activeDispatch(task) })).filter((item): item is { task: AgentTask; dispatch: HandoffDispatch } => item.dispatch?.state === "scheduled")
      // The owner's own order: waiting time never overtakes it.
      .sort((a, b) => b.task.priority - a.task.priority || a.task.createdAt.localeCompare(b.task.createdAt));
    // A slot freed in the middle of this pass belongs to the first task that waited for it, not to the next one in line.
    const awaited = new Set<string>();
    for (const item of scheduled) await this.activateScheduledDispatch(item.task, item.dispatch, awaited);
    const waiting = [...this.tasks.values()].filter(task => WAITING_STATES.has(task.state) && !task.callerExecution && !isLegacyChatgptBrowserTask(task) && !this.running.has(task.id) && !task.pauseRequestedAt && !this.verifying.has(task.id) && (!task.nextAttemptAt || Date.parse(task.nextAttemptAt) <= this.now()))
      .sort((a, b) => Number(b.resourceOrigin === "owner") - Number(a.resourceOrigin === "owner") || this.effectivePriority(b) - this.effectivePriority(a) || a.createdAt.localeCompare(b.createdAt));
    // A heavy task that has waited long blocks lower-priority heavy work from overtaking it again.
    const oldestHeavy = waiting.find(task => this.waitedMinutes(task) >= STARVATION_MINUTES && this.isHeavy(task) && (task.resourceOrigin === "owner" || !waiting.some(item => item.resourceOrigin === "owner" && this.isHeavy(item))));
    const starving = oldestHeavy && await this.canStartHeavyTurn(oldestHeavy) ? oldestHeavy : undefined;
    for (const task of waiting) {
      if (starving && task !== starving && this.isHeavy(task) && (starving.resourceOrigin === "owner" && task.resourceOrigin !== "owner" || (starving.resourceOrigin ?? "agent") === (task.resourceOrigin ?? "agent") && this.effectivePriority(task) <= this.effectivePriority(starving))) {
        await this.wait(task, "waiting_resources", `Пропускает вперёд давно ждущую тяжёлую задачу ${starving.id}.`);
        continue;
      }
      await this.tryStart(task);
    }
  }

  private effectivePriority(task: AgentTask): number {
    const affinity = this.isHeavy(task) && this.deps.dispatcher.recentHeavyRuntime() === this.probes.get(task.executor ?? "local_route")?.runtimeId ? 5 : 0;
    return task.priority + Math.min(40, this.waitedMinutes(task) * AGING_POINTS_PER_MINUTE) + affinity;
  }

  /** Aging grants precedence only to work that can start now; an unavailable
   * model, locked workspace or unsatisfied resource demand cannot freeze all peers. */
  private async canStartHeavyTurn(task: AgentTask): Promise<boolean> {
    if (task.dependsOn?.some(id => this.tasks.get(id)?.state !== "verified")) return false;
    const candidate = this.rank(task).find(item => item.suitable && item.available && !task.excludedExecutors[item.executorId]);
    if (!candidate || !this.deps.registry.policyForAgent(task.agentId).canUseHeavyGpu) return false;
    const adapter = this.adapter(candidate.executorId)!;
    const request = adapter.resourceRequest(task, this.probes.get(adapter.id));
    if (request.class !== "heavy") return false;
    const keys = lockKeysNeeded(task);
    if (this.deps.locks.list().some(lock => lock.ownerTaskId !== task.id && keys.some(key => lockKeysOverlap(key, lock.key)))) return false;
    const admission = await this.deps.dispatcher.preview({ ...request, holder: task.id, agentId: task.agentId, purpose: "Проверка готовности старшей задачи", origin: this.resourceOriginForTask(task.id), requiresExplicitRuntimeConfirmation: true }).catch(() => ({ granted: false }));
    return admission.granted;
  }

  /** Time spent waiting (not executing): queue aging and starvation count this, not age since submission. */
  private waitedMinutes(task: AgentTask): number {
    const current = task.waiting && WAITING_STATES.has(task.state) ? Math.max(0, (this.now() - Date.parse(task.waiting.since)) / 60_000) : 0;
    return (task.waiting?.minutes ?? (task.waiting ? 0 : (this.now() - Date.parse(task.createdAt)) / 60_000)) + current;
  }
  private isHeavy(task: AgentTask): boolean {
    const adapter = this.adapter(task.executor) ?? this.adapter(this.rank(task).find(candidate => candidate.suitable)?.executorId);
    return adapter ? adapter.resourceRequest(task, this.probes.get(adapter.id)).class === "heavy" : false;
  }

  /** ignorePin: the preferred local executor is waiting for GPU/RAM, so the other allowed executors compete on equal terms. */
  rank(task: AgentTask, preference = this.deps.preferredTier?.(), ignorePin = false): RouteCandidate[] {
    const policy = this.deps.registry.policyForAgent(task.agentId);
    // 09.12.2026, owner: the 30.11 rule «smart models by subscription only for the owner's work» was wrong and is
    // removed; every task ranks executors by its own policy, quota and quality as before it.
    return rankExecutors({ spec: ignorePin ? { ...task.spec, executor: "auto" } : task.spec, policy, adapters: this.deps.adapters, probes: this.probes, preference, availability: (id, tier) => this.deps.ledger.availability(id, tier), rung: task.ladder?.rung,
      escalate: weakerAttemptRefused(task, this.deps.adapters), refusedWeak: refusedWeakExecutors(task, this.deps.adapters), measured: this.measured() });
  }

  /** The queue ranks many tasks every few seconds; what executors have proved changes far slower. */
  private measuredCache?: { at: number; value: MeasuredAcceptance };
  private measured(): MeasuredAcceptance {
    if (!this.measuredCache || this.now() - this.measuredCache.at > 5 * 60_000 || this.now() < this.measuredCache.at) this.measuredCache = { at: this.now(), value: measuredAcceptance([...this.tasks.values()], this.now()) };
    return this.measuredCache.value;
  }

  /**
   * T06 of the self-learning model selection goal, wired as an observer: logs
   * what the measured-performance selector would have picked for this attempt
   * next to what the dispatcher actually ran, never the other way round. The
   * router's own suitable-candidate list (already computed for this attempt,
   * kept on task.routing) stays the sole source of "who may run this"; this
   * only ranks within it. A failure here is a reporting gap, never a task
   * failure, so it never reaches the caller.
   */
  private async recordShadowRecommendation(task: AgentTask, actualExecutorId: string): Promise<void> {
    try {
      const candidates = task.routing?.candidates;
      if (!candidates) return;
      const kind = inferTaskKind(task.spec);
      const recommendation = shadowRoutingRecommendation(candidates, summarizeExecutorPerformance([...this.tasks.values()]), kind, { actualExecutorId });
      if (!recommendation.recommendedExecutorId) return;
      await this.event(task, "shadow_routing_recommendation", recommendation.agreesWithActual
        ? `Теневой выбор модели совпал с фактическим: ${actualExecutorId} (${recommendation.reason}).`
        : `Теневой выбор модели разошёлся: рекомендован ${recommendation.recommendedExecutorId}, фактически выбран ${actualExecutorId} (${recommendation.reason}).`,
        { kind: recommendation.kind, recommendedExecutorId: recommendation.recommendedExecutorId, actualExecutorId, agreesWithActual: recommendation.agreesWithActual, reason: recommendation.reason });
    } catch { /* shadow mode never blocks the dispatcher */ }
  }

  private async tryStart(task: AgentTask, subscriptionFallback = false): Promise<void> {
    if (task.cancelRequestedAt) { await this.finish(task, "cancelled", "Отменена до запуска."); return; }
    if (task.pauseRequestedAt) { await this.setState(task, "paused", "Приостановлена до запуска."); return; }
    // D-28: a manual task runs only the owner's own dispatch: no routing, ladder, local qualification or retries.
    if (task.spec.dispatch === "manual") { await this.tryStartManual(task); return; }
    if (task.dependsOn?.length) {
      // D-03: a failed sub-task is a failed approach, not a question to the owner. The parent goes on another way.
      const lost = task.dependsOn.filter(id => { const child = this.tasks.get(id); return !child || child.state === "failed" || child.state === "cancelled"; });
      // An explicit stage order (spec.after, e.g. design → implementation) is a gate, not a sub-task: without the
      // accepted earlier stage this one has nothing to build on. The goal replans; the stage does not run blind.
      const gate = lost.filter(id => task.spec.after?.includes(id));
      if (gate.length) { await this.giveUp(task, `Предыдущий этап ${gate.join(", ")} не принят; этот этап без него не выполняется. Цель перепланируется.`); return; }
      if (lost.length) {
        task.dependsOn = task.dependsOn.filter(id => !lost.includes(id));
        await this.event(task, "dependency_lost", `Подзадачи ${lost.join(", ")} не дали результата; цель продолжается другим путём.`);
      }
      const dependencies = task.dependsOn.map(id => this.tasks.get(id)!);
      if (dependencies.some(child => child.state !== "verified")) {
        const owner = dependencies.filter(child => child.state === "blocked").map(child => child.id);
        await this.wait(task, "waiting_executor", `Ждёт приёмки подзадач: ${task.dependsOn.join(", ")}${owner.length ? ` (у ${owner.join(", ")} вопрос к владельцу)` : ""}`);
        return;
      }
      task.nextStep = [
        dependencies.length ? `Продолжить с независимо принятыми подзадачами: ${dependencies.map(child => `${child.id}: ${child.result?.summary ?? child.reason}`).join("; ")}` : "",
        lost.length ? `Подзадачи ${lost.join(", ")} не дали результата: достичь цели другим путём, не повторяя их.` : ""
      ].filter(Boolean).join(" ");
      task.dependsOn = undefined;
    }
    if (this.attemptsOnStrategy(task) >= this.attemptCap(task)) {
      if (!(await this.rotateStrategy(task, `исчерпаны попытки способа ${task.strategy ?? "approach-1"}`))) { await this.giveUp(task, "последний способ тоже исчерпал попытки"); return; }
    }
    let budget = this.chainBudget(task.chain.rootTaskId);
    const timeLeft = this.timeLeftMs(task);
    if (timeLeft.ms <= 0) { await this.blockBudget(task, timeLeft.reason); return; }

    const preference = subscriptionFallback ? "subscription" : this.deps.preferredTier?.() ?? "local";
    const candidates = this.rank(task, preference, subscriptionFallback);
    const checkedAt = this.iso();
    const shadow = task.routing?.shadow ?? beginModelSelectionShadow(task, candidates, checkedAt);
    task.routing = { checkedAt, preference, candidates, ...(shadow ? { shadow } : {}), ...(subscriptionFallback ? { resourceReason: task.routing?.resourceReason } : {}) };
    const suitable = candidates.filter(candidate => candidate.suitable);
    const subscriptionReady = candidates.some(c => c.tier === "subscription" && c.suitable && c.available);
    // A ready free cloud executor replaces a closed subscription; the local shell is not qualified for it (api-executors §2.3).
    const freeReady = candidates.some(c => c.tier === "free" && c.suitable && c.available);
    if ((!task.spec.executor || task.spec.executor === "auto") && task.workdir && this.deps.ledger.limits.localFallbackEnabled !== false && !candidates.some(c => c.tier === "local" && c.suitable && c.available) && (preference === "local" || !subscriptionReady) && !freeReady) {
      const qualification = await this.deps.prepareLocal?.(task);
      if (!subscriptionReady && qualification && !["verified", "failed", "cancelled", "blocked"].includes(qualification.state)) {
        task.dependsOn = [...new Set([...(task.dependsOn ?? []), qualification.id])];
        await this.wait(task, "waiting_executor", `Проверяется локальная агентная оболочка: ${qualification.id}. Исходная задача и её прогресс сохранены.`); return;
      }
    }
    if (budget.subscriptionRunsLeft <= 0 && suitable.some(candidate => candidate.tier === "subscription")
      && await this.reallocateSubscriptionRuns(task, "исчерпан запас подписочных запусков цепочки")) budget = this.chainBudget(task.chain.rootTaskId);
    if (suitable.length && suitable.every(candidate => candidate.tier === "subscription") && budget.subscriptionRunsLeft <= 0) {
      if (suitable.some(candidate => this.deps.ledger.availability(candidate.executorId, candidate.tier).usable)) {
          if (task.agentId !== "owner") {
            await this.giveUp(task, "Исчерпан автоматический потолок подписочных запусков цепочки; защита от повторов сохранена, решение владельца не требуется.");
          } else await this.blockBudget(task, "Достигнут потолок подписочных запусков, установленный владельцем; это не квота провайдера.");
          return;
        }
      await this.waitForExecutor(task, "Квоты подписок исчерпаны; жду сброса по журналу квот."); return;
    }
    const preferred = task.spec.executor && task.spec.executor !== "auto" ? candidates.find(candidate => candidate.executorId === task.spec.executor) : undefined;
    if (preferred && !preferred.suitable && !task.attempts.length && task.state === "queued") {
      await this.event(task, "routing", `Предпочтённый исполнитель ${preferred.label} не подходит: ${preferred.reasons.join("; ")}.`);
    }
    if (!suitable.length && candidates.length && candidates.every(candidate => candidate.reasons.some(reason => reason === NOT_PERMITTED_REASON || reason.startsWith(WRONG_KIND_REASON)))) {
      // 28.11.2026: t-20261113-abcb063f waited two weeks for an executor its own policy forbade. Nothing in the
      // catalog can change that, so the task stops with the reason instead of becoming a zombie.
      await this.finish(task, "failed", `Ни один исполнитель не может взять задачу: её политика или вид работы исключают всех (${candidates.map(candidate => `${candidate.label} — ${candidate.reasons.join(", ")}`).join("; ")}). Ожидание ничего не изменит: поставьте задачу заново с подходящим видом работы или исполнителем.`, "no_executor_possible");
      return;
    }
    if (!suitable.length) {
      // A missing capability is engineering work, not an owner question: wait and re-read the catalog.
      await this.waitForExecutor(task, `Нет подходящего исполнителя: ${candidates.map(candidate => `${candidate.label} — ${candidate.reasons.join(", ")}`).join("; ")}.`);
      return;
    }
    const notes: string[] = [];
    let permanent = true;
    let loginNeeded = false;
    let chosen: RouteCandidate | undefined;
    for (const candidate of suitable) {
      const excluded = task.excludedExecutors[candidate.executorId];
      if (excluded) {
        // A login or model outage excludes the executor only until it is back: once the probe sees the subscription
        // login again and the ledger allows it, the task may use it (18.11.2026: a one-off 403 parked tasks for a day).
        const recovered = /^(ошибка авторизации|модель недоступна) в попытке/.test(excluded) && this.probes.get(candidate.executorId)?.authenticated === true;
        const temporary = recovered || /лимит|частоты/.test(excluded);
        if (!temporary || !this.deps.ledger.availability(candidate.executorId, candidate.tier).usable) { notes.push(`${candidate.label}: ${excluded}`); if (temporary) permanent = false; continue; }
        delete task.excludedExecutors[candidate.executorId];
      }
      const probe = this.probes.get(candidate.executorId);
      if (!probe?.installed) { notes.push(`${candidate.label}: ${probe?.detail ?? "не обнаружен"}`); continue; }
      if (probe.authenticated === false) { if (candidate.executorId !== "chatgpt_shift") loginNeeded = true; notes.push(`${candidate.label}: ${probe.detail ?? "исполнитель недоступен"}`); continue; }
      if (candidate.tier === "subscription" && budget.subscriptionRunsLeft <= 0) { notes.push(`${candidate.label}: бюджет подписочных запусков цепочки исчерпан`); continue; }
      const availability = this.deps.ledger.availability(candidate.executorId, candidate.tier);
      if (!availability.usable) { notes.push(`${candidate.label}: ${availability.reason}`); if (!availability.permanent) permanent = false; continue; }
      chosen = candidate;
      break;
    }
    if (!chosen) {
      // A prior review can exclude Codex assuming Claude will take over. If Claude is disabled,
      // allow a bounded new strategy using the working CLI rather than parking forever.
      const stranded = Object.entries(task.excludedExecutors).find(([id, reason]) =>
        /Повтор без прогресса; требуется другой исполнитель|^Способ исчерпан; следующий способ — у другого исполнителя/.test(reason)
        && this.rank(task).some(candidate => candidate.executorId === id && candidate.suitable
          && candidate.installed && candidate.authenticated !== false
          && this.deps.ledger.availability(candidate.executorId, candidate.tier).usable)
        && !this.hasUsableAlternativeExecutor(task, id));
      if (stranded) {
        if (!(await this.rotateStrategy(task, "альтернативный исполнитель недоступен; требуется новый подход"))) {
          await this.giveUp(task, "повторы без прогресса; других доступных исполнителей нет");
          return;
        }
        delete task.excludedExecutors[stranded[0]];
        task.spec.executor = stranded[0];
        task.nextAttemptAt = undefined;
        await this.setState(task, "queued", `Новая ограниченная попытка через ${stranded[0]} с другим подходом.`, "routing_retry");
        return;
      }
      const loginExcluded = Object.entries(task.excludedExecutors).some(([id, reason]) => id !== "chatgpt_shift" && /вход|авториз/i.test(reason));
      if (permanent && (loginNeeded || loginExcluded)) {
        // Missing CLI authentication is executor availability, not an owner decision; retry routing later.
        await this.waitForExecutor(task, `Исполнители требуют повторной авторизации: ${notes.join("; ")}. Проверю доступность снова без обращения к владельцу.`);
      } else if (permanent) {
        await this.waitForExecutor(task, `Подходящих исполнителей сейчас нет: ${notes.join("; ")}.`);
      } else { await this.wait(task, "waiting_executor", `Ждёт исполнителя: ${notes.join("; ")}.`); await this.recordWaiting(task); }
      return;
    }

    const adapter = this.adapter(chosen.executorId)!;
    task.routing.selected = adapter.id;
    if (task.routing.shadow) {
      task.routing.shadow.actualExecutor = adapter.id;
      if (chosen.model) task.routing.shadow.actualModel = chosen.model;
    }
    if (!(await this.reconcileEffects(task))) { await this.setState(task, "unknown_outcome", "Исход внешнего действия неизвестен; сначала восстановить состояние. Повторное исполнение запрещено."); return; }
    if (task.spec.isolation === "worktree" && task.workdir && !task.worktree) {
      const repo = (await gitTopLevel(task.workdir))!;
      const path = join(this.deps.worktreeRoot, task.id);
      const branch = `agent/${task.id}`;
      const guard = this.deps.locks.tryAcquire([`service:git-worktree:${repo}`], { taskId: task.id, agentId: task.agentId });
      if (!guard.ok) { await this.wait(task, "waiting_resources", "Другой задаче создают worktree в этом репозитории."); return; }
      try { await createWorktree(repo, path, branch); }
      catch (error) {
        // A transient git/filesystem problem: retry later instead of parking the task for the owner.
        this.deps.locks.releaseOwner(task.id);
        task.nextAttemptAt = new Date(this.now() + 5 * 60_000).toISOString();
        await this.wait(task, "waiting_resources", `Не удалось создать worktree, повтор через 5 мин: ${error instanceof Error ? error.message : error}`);
        await this.deps.store.saveTask(task);
        return;
      }
      this.deps.locks.releaseOwner(task.id);
      task.worktree = { path, branch, repo };
      task.workdir = path;
      await this.event(task, "worktree", `Отдельный worktree ${path} на ветке ${branch}.`);
    }

    const lockKeys = [...(task.workdir ? [workspaceLockKey(task.workdir)] : []), ...(task.agentId === "app:buzha" && task.spec.actor === "buzha" ? [BUZHA_BROWSER_LOCK] : [])];
    const lock = this.deps.locks.tryAcquire(lockKeys, { taskId: task.id, agentId: task.agentId });
    if (!lock.ok) {
      await this.wait(task, "waiting_resources", `Рабочая копия занята: ${lock.conflicts.map(conflict => `${conflict.key} — задача ${conflict.heldBy} (${conflict.ownerAgentId}${conflict.state === "suspect" ? ", ждёт сверки после сбоя" : ""})`).join("; ")}.`);
      return;
    }
    task.lockKeys = lockKeys;
    const request = adapter.resourceRequest(task, this.probes.get(adapter.id));
    if (request.class === "heavy" && !this.deps.registry.policyForAgent(task.agentId).canUseHeavyGpu) { this.deps.locks.releaseOwner(task.id); await this.block(task, "owner_decision", "Политика поручителя не разрешает тяжёлую работу GPU; изменить её может только владелец.", "permissions"); return; }
    const decision = await this.deps.dispatcher.acquire({ ...request, holder: task.id, agentId: task.agentId, purpose: `${task.id} · ${adapter.label}`, origin: this.resourceOriginForTask(task.id), requiresExplicitRuntimeConfirmation: true,
      ttlMs: 5 * 60_000 });
    if (!decision.granted) {
      // Never hold the working copy while waiting for GPU/RAM or the work window.
      this.deps.locks.releaseOwner(task.id);
      task.lockKeys = [];
      // A preferred executor named together with other allowed ones is a preference, not a pin: on 11.11.2026 an
      // owner's SMS waited for the GPU behind Stable Diffusion while the permitted subscription stood idle.
      const softPin = !task.spec.executor || task.spec.executor === "auto" || Boolean(task.spec.allowedExecutors?.some(id => id !== task.spec.executor));
      if (!subscriptionFallback && chosen.tier === "local" && softPin && budget.subscriptionRunsLeft > 0 && candidates.some(c => c.suitable && c.available && c.tier === "subscription" && !task.excludedExecutors[c.executorId])) {
        task.routing.resourceReason = decision.reason;
        await this.event(task, "routing_resource_fallback", `Локальный исполнитель ждёт ресурсов: ${decision.reason}. Проверяю доступную подписку.`);
        await this.tryStart(task, true); return;
      }
      if (task.resourceOrigin === "owner" && request.class === "heavy" && decision.waitFor === "resources" && /Тяжёлый слот занят|Рантайм .* уже занят/.test(decision.reason)) this.deps.dispatcher.requestOwnerTurn(task.id, task.title);
      await this.wait(task, decision.waitFor === "window" ? "waiting_window" : "waiting_resources", decision.reason);
      return;
    }
    if (Object.entries(task.spec.resourceLimits ?? {}).some(([key, limit]) => decision.lease[key as "vramMiB" | "ramMiB" | "cpuSlots"] > limit)) { this.deps.dispatcher.release(decision.lease.id); await this.blockBudget(task, "Оценка ресурсов исполнителя превышает ограничения контракта."); this.deps.locks.releaseOwner(task.id); return; }
    await this.launch(task, adapter, decision.lease);
  }

  private async launch(task: AgentTask, adapter: ExecutorAdapter, lease: Lease, dispatch?: HandoffDispatch): Promise<void> {
    const attempt: Attempt = { n: task.attempts.length + 1, executor: adapter.id, startedAt: this.iso(), strategy: task.strategy ?? "original", baseline: await this.snapshot(task.workdir),
      ...(dispatch ? { dispatchId: dispatch.id, requestedModel: dispatch.model, promptVersion: dispatch.promptVersion, ...(dispatch.effort ? { effort: dispatch.effort } : {}) } : {}) };
    if (adapter.profile.gatewayManaged) attempt.modelCalls = [];
    if (task.cancelRequestedAt || task.pauseRequestedAt || this.closed) { this.deps.dispatcher.release(lease.id); this.deps.locks.releaseOwner(task.id); task.lockKeys = []; if (task.cancelRequestedAt) await this.finish(task, "cancelled", "Отменена до запуска."); else if (task.pauseRequestedAt) await this.setState(task, "paused", "Приостановлена до запуска."); return; }
    // Workspace snapshotting also yields. A withdrawn request must never create an attempt,
    // and a superseded automatic selection must not run after the owner takes the task over.
    if (dispatch ? activeDispatch(task) !== dispatch : task.spec.dispatch === "manual") {
      this.deps.dispatcher.release(lease.id, { measured: false });
      this.deps.locks.releaseOwner(task.id);
      task.lockKeys = [];
      await this.deps.store.saveTask(task);
      return;
    }
    // Admission and baseline collection yield. The owner can finish a goal with open
    // stages during either wait. Do not create a new attempt between reaper passes.
    const closed = this.closedGoalReason(task);
    if (closed) {
      this.deps.dispatcher.release(lease.id, { measured: false });
      this.deps.locks.releaseOwner(task.id);
      task.lockKeys = [];
      if (dispatch) {
        dispatch.state = "refused";
        dispatch.endedAt = this.iso();
        dispatch.reason = closed;
      }
      await this.cancelAsSystem(task.id, "goal close", closed);
      return;
    }
    const partial = task.attempts.at(-1)?.changedFiles?.length && task.spec.onPartial === "continue" ? task.attempts.at(-1) : undefined;
    task.attempts.push(attempt);
    if (dispatch) dispatch.attemptN = attempt.n;
    task.executor = adapter.id;
    task.leaseId = lease.id;
    task.startedAt ??= attempt.startedAt;
    const controller = new AbortController();
    const end = adapter.profile.gatewayManaged ? () => {} : this.deps.ledger.begin(adapter.id);
    const heartbeat = setInterval(() => { this.deps.dispatcher.heartbeat(lease.id); }, 30_000);
    heartbeat.unref?.();
    this.running.set(task.id, { controller, heartbeat });
    await this.setState(task, "running", `Выполняет ${adapter.label}.`, "started", { executor: adapter.id, leaseId: lease.id, attempt: attempt.n });
    await this.recordShadowRecommendation(task, adapter.id);

    const budget = this.chainBudget(task.chain.rootTaskId);
    const wallMinutes = dispatch ? dispatch.timeoutMinutes : Math.max(1 / 60, this.timeLeftMs(task).ms / 60_000);
    const childIdentity = this.deps.registry.taskAgent(task.id, `${adapter.label} · ${task.title}`);
    const token = this.deps.registry.issueTaskToken(task.id, (wallMinutes + 30) * 60_000);
    const brief = agentBrief(childIdentity, { taskId: task.id, chainDepth: task.chain.depth, apiUrl: this.deps.apiUrl,
      budget: `${budget.tasksLeft} sub-tasks, ${Number.isFinite(budget.subscriptionRunsLeft) ? `${budget.subscriptionRunsLeft} subscription runs (owner cap)` : "subscription runs by the quota ledger only"}, ${Math.round(budget.activeMinutesLeft)} active min` });
    const signal = (text: string) => noteSignal(attempt, text, this.iso());
    const log = (line: string) => { signal(line); void this.deps.store.appendLog(task.id, `${new Date(this.now()).toISOString()} ${line}\n`); };
    const context = { origin: "agent" as const, resourceOrigin: this.resourceOriginForTask(task.id), agentId: childIdentity.id, taskId: task.id, heldRuntimes: lease.runtimeId ? [lease.runtimeId] : [] };
    let timeout: NodeJS.Timeout | undefined;
    const interrupted = new Promise<ExecutorOutcome>(resolve => {
      timeout = setTimeout(() => { controller.abort(); resolve({ ok: false, failureClass: "timeout", message: "Истёк лимит времени этапа исполнителя." }); }, wallMinutes * 60000);
      this.running.get(task.id)!.timeout = timeout;
      controller.signal.addEventListener("abort", () => { if (attempt.pid && !adapter.profile.settlesAbort) killProcessTree(attempt.pid); const stopped = this.stopRequested.delete(task.id); resolve({ ok: false, failureClass: task.cancelRequestedAt || stopped ? "cancelled" : "timeout", message: task.cancelRequestedAt ? "Отменено поручителем." : stopped ? "Попытка остановлена владельцем; задача сохранена и может быть отправлена снова." : "Истёк лимит времени этапа." }); }, { once: true });
    });
    // F: 2–3 knowledge sections as hints, only for executors whose context is large enough (not 8k local models).
    // The owner's own dispatch sends his exact text, so nothing is looked up for it; a hint is never waited for long.
    const roomy = !dispatch && (adapter.profile.maxContextTokens ?? 0) >= 32_000;
    const hints = roomy ? await within(this.deps.knowledgeHints?.(task), HINT_WAIT_MS).catch(() => undefined) : undefined;
    const tools = roomy ? await within(this.deps.toolHints?.(task), HINT_WAIT_MS).catch(() => undefined) : undefined;
    // D-28: the owner's dispatch sends exactly the saved prompt version he saw (plus the effect protocol, if any).
    const prompt = dispatch ? (task.handoff!.prompts.find(version => version.n === dispatch.promptVersion)?.text ?? buildTaskPrompt(task, partial)) + effectProtocol(task)
      : buildTaskPrompt(task, partial) + (hints ? `\n\n${hints}` : "") + (tools ? `\n\n${tools}` : "") + this.designConstraints(task);
    const outcome = opsContext.run(context, () => adapter.run({
      task: structuredClone(task), workdir: task.workdir, prompt, brief, signal: controller.signal,
      env: { SNARKROUTE_AGENT_TOKEN: token, SNARKROUTE_TASK_ID: task.id, SNARKROUTE_API_URL: this.deps.apiUrl },
      timeoutMs: wallMinutes * 60_000, maxTurns: dispatch ? 400 : task.spec.budget?.maxTurns ?? 40, expectedModel: this.probes.get(adapter.id)?.model, log, modelTier: dispatch ? undefined : task.modelTier,
      ...(dispatch ? { model: dispatch.model, effort: dispatch.effort, onSession: (sessionId: string, model?: string) => {
        // The executor's own session id is the receipt; until then the dispatch is only «Отправляется».
        attempt.sessionId = sessionId;
        dispatch.sessionId = sessionId; dispatch.acceptedAt ??= this.iso(); dispatch.state = "running"; if (model && !model.startsWith("<")) dispatch.actualModel = model;
        void this.persist(task, "handoff_accepted", `${adapter.label} принял задачу: сессия ${sessionId}${model ? `, модель ${model}` : ""}.`, { dispatchId: dispatch.id, sessionId, model });
      } } : {}),
      remainingSubscriptionRuns: budget.subscriptionRunsLeft,
      onToolCall: async call => { signal(`инструмент ${call.tool}`); (attempt.toolCalls ??= []).push(call); await this.persist(task, "tool_result", `${call.tool}: ${call.ok ? "получен результат" : "ошибка"}`, { callId: call.id, tool: call.tool, ok: call.ok }); },
      onModelCall: async call => { signal(`модель ${call.model}`); const existing = call.id && attempt.modelCalls?.find(c => c.id === call.id); if (existing) Object.assign(existing, call); else (attempt.modelCalls ??= []).push(call); attempt.requestedModel = call.model; if (call.ok) { attempt.model = call.model; attempt.provider = call.provider; } await this.persist(task, "model_call", `${call.provider} · ${call.model}: ${call.ok ? "ответ" : "запрос или ошибка"}`); },
      checkpoint: async state => { signal("сохранён шаг"); (task.executorState ??= {})[adapter.id] = structuredClone(state); await this.persist(task, "executor_checkpoint", `Сохранён шаг ${adapter.id}.`); },
      onPid: pid => {
        // Persisted at once: after a crash this pid is how SnarkRoute tells a live run from a lost one.
        attempt.pid = pid;
        if (dispatch) dispatch.pid = pid;
        void this.deps.store.saveTask(task);
        void processImage(pid).then(image => { if (image) { attempt.pidImage = image; return this.deps.store.saveTask(task); } });
      }
    }));
    void (adapter.profile.settlesAbort ? outcome : Promise.race([outcome, interrupted]))
      .catch(error => ({ ok: false, failureClass: "process" as FailureClass, message: error instanceof Error ? error.message : String(error) }))
      .then(result => { if (timeout) clearTimeout(timeout); end(); return this.complete(task, attempt, result, lease); })
      .catch(error => this.recoverVerificationError(task, error))
      .finally(() => { clearInterval(heartbeat); end(); this.running.delete(task.id); this.kick(); });
  }

  private async complete(task: AgentTask, attempt: Attempt, outcome: ExecutorOutcome, lease: Lease): Promise<void> {
    if (this.closed) return; // A new process owns recovery after shutdown, never a late callback from this one.
    if (!outcome.ok && attempt.pid && await this.alive(attempt.pid, attempt.pidImage)) { this.watching.add(task.id); await this.setState(task, "unknown_outcome", `Процесс ${attempt.pid} ещё жив после прерывания; сначала дождаться завершения и восстановить результат. Повтор запрещён.`); return; }
    // Scarce resources go back first: verification and waiting never hold the GPU.
    this.deps.dispatcher.release(lease.id);
    task.leaseId = undefined;
    attempt.endedAt = this.iso();
    attempt.sessionId = outcome.sessionId;
    attempt.model = outcome.model ?? attempt.model;
    attempt.provider = outcome.provider ?? attempt.provider;
    if (outcome.externalEffects === "none") attempt.externalEffects = "none";
    attempt.changedFiles = changedPaths(attempt.baseline, await this.snapshot(task.workdir));
    const adapter = this.adapter(attempt.executor)!;
    const dispatch = task.handoff?.dispatches.find(item => item.attemptN === attempt.n && item.id === attempt.dispatchId);
    if (dispatch) {
      dispatch.endedAt = attempt.endedAt; dispatch.changedFiles = attempt.changedFiles.slice(0, 200);
      dispatch.sessionId = outcome.sessionId ?? dispatch.sessionId; if (outcome.model) dispatch.actualModel = outcome.model;
      dispatch.state = outcome.ok ? "finished" : "failed";
      dispatch.reason = (outcome.ok ? outcome.message : `${failureLabel(outcome.failureClass ?? "process")}: ${outcome.message}`).slice(0, 2000);
    }
    if (outcome.quotaReport) this.deps.ledger.recordQuotaReport(adapter.id, outcome.quotaReport);
    this.deps.ledger.recordMeasuredRun(adapter.id, { kind: "delegated", inputTokens: outcome.usage?.inputTokens, outputTokens: outcome.usage?.outputTokens });
    if (outcome.budgetExhausted) {
      attempt.outcome = "failed"; attempt.failureClass = "budget"; attempt.error = outcome.budgetExhausted;
      if (/подписоч/i.test(outcome.budgetExhausted) && await this.reallocateSubscriptionRuns(task, outcome.budgetExhausted)) {
        attempt.budgetContinued = true;
        this.deps.locks.releaseOwner(task.id); task.lockKeys = []; task.spec.onPartial = "continue";
        await this.setState(task, "queued", "Запас подписочных шагов расширен по журналу квот; продолжаю с текущего состояния.", "budget_reallocated"); return;
      }
      await this.blockBudget(task, outcome.budgetExhausted); return;
    }
    if (outcome.waitForResources) { attempt.outcome = "unknown"; attempt.resourceWait = !attempt.modelCalls?.some(call => call.ok) && !attempt.toolCalls?.length; task.nextAttemptAt = this.retryAt(task, 30000); this.deps.locks.releaseOwner(task.id); task.lockKeys = []; await this.setState(task, "waiting_resources", outcome.waitForResources, "resource_wait"); await this.recordWaiting(task); return; }
    if (!outcome.ok && outcome.failureClass === "verification" && /operation_refused_or_unknown/.test(outcome.message)) {
      attempt.outcome = "failed"; attempt.failureClass = "verification"; attempt.error = outcome.message;
      if (!(await this.reconcileEffects(task))) {
        await this.setState(task, "unknown_outcome", "Браузерная операция с неизвестным исходом; независимая сверка необходима, повтор запрещён.");
      } else {
        await this.giveUp(task, `Технический отказ браузерного транспорта: ${outcome.message}`);
      }
      return;
    }
    if (outcome.waitForTaskIds?.length) {
      attempt.outcome = "unknown"; task.dependsOn = outcome.waitForTaskIds; task.nextStep = outcome.message;
      this.deps.locks.releaseOwner(task.id); task.lockKeys = [];
      await this.setState(task, "waiting_executor", `Работа сохранена; ждёт подзадач ${outcome.waitForTaskIds.join(", ")}.`, "delegated_wait"); return;
    }
    if (outcome.ok) {
      attempt.outcome = "succeeded";
      this.deps.ledger.recordSuccess(adapter.id);
      const artifactPath = outcome.artifactText ? await this.deps.store.writeArtifact(task.id, "result.md", outcome.artifactText) : undefined;
      task.result = {
        summary: (outcome.summary ?? outcome.message).slice(0, 20_000), executor: adapter.id, model: outcome.model, provider: outcome.provider, changedFiles: attempt.changedFiles,
        checks: [], workdir: task.workdir, branch: task.worktree?.branch, artifactPath, usage: outcome.usage,
        cost: { tier: adapter.profile.costTier, providerCost: outcome.providerCostUsd ?? 0, note: {
          subscription: "Подписка: без оплаты за запрос, расходует квоту.", local: "Локально: 0.",
          free: "Бесплатная облачная модель: 0, расходует лимиты провайдера.",
          paid: `Платный API в недельном лимите провайдера (D-17): $${(outcome.providerCostUsd ?? 0).toFixed(4)}.` }[adapter.profile.costTier] }
      };
      await this.event(task, "executor_finished", `${adapter.label}: ${outcome.message} Изменено файлов: ${attempt.changedFiles.length}.`, { changedFiles: attempt.changedFiles.slice(0, 100) });
      if (task.cancelRequestedAt) { await this.finish(task, "cancelled", "Отменена; исполнитель успел завершить работу, результат сохранён без проверки."); return; }
      await this.runVerification(task).catch(error => this.recoverVerificationError(task, error));
      return;
    }

    attempt.outcome = outcome.failureClass === "cancelled" ? "cancelled" : "failed";
    attempt.failureClass = outcome.failureClass;
    attempt.error = outcome.message.slice(0, 2000);
    const failure = outcome.failureClass ?? "process";
    if (["quota_exhausted", "rate_limited", "auth", "network"].includes(failure)) {
      this.deps.ledger.recordFailure(adapter.id, { class: failure, message: outcome.message, resetsAt: outcome.resetsAt, source: `delegated run ${task.id}`, ...(outcome.quotaScope === "model" ? { model: outcome.model } : {}) });
    }
    await this.event(task, "executor_failed", `${adapter.label}: ${failureLabel(failure)} — ${outcome.message.slice(0, 500)}`, { failureClass: failure, changedFiles: attempt.changedFiles.slice(0, 100) });
    if (failure === "cancelled" && task.spec.dispatch !== "manual" || task.cancelRequestedAt) { await this.finish(task, "cancelled", `Отменена${attempt.changedFiles.length ? `; остались изменения в ${attempt.changedFiles.length} файлах` : ""}.`); return; }
    const errorVerdict = { criterionId: "executor", status: "missing" as const, evidenceIds: [], reason: `${failure}: ${attempt.error}` };
    // An expired login sends the work to another executor first; only when none is left is it the owner's sign-in (external barrier).
    const failureDecision = makeReview(task, [errorVerdict], ["quota_exhausted", "rate_limited", "model_unavailable"].includes(failure) ? "wait_resource" : failure === "auth" ? "change_approach" : "continue",
      `${failureLabel(failure)}: ${attempt.error}`, failure === "auth" ? "Восстановить вход исполнителя по подписке либо выбрать другого разрешённого исполнителя." : "Сохранить текущее состояние, проверить внешние действия и продолжить в рамках бюджета.", this.iso());
    failureDecision.failureSignature = createHash("sha256").update(`${failure}|${adapter.id}|${failureText(attempt.error)}`).digest("hex");
    failureDecision.resultFingerprint = createHash("sha256").update(JSON.stringify((await this.snapshot(task.workdir)).entries)).digest("hex");
    const repeated = (task.reviews ?? []).filter(review => review.failureSignature === failureDecision.failureSignature && review.resultFingerprint === failureDecision.resultFingerprint).length;
    // The same error with ever-changing files (a log, a half-written draft) is a loop too: it gets twice the patience, not all of it.
    const limit = task.spec.retry?.sameFailureLimit ?? 2, sameError = (task.reviews ?? []).filter(review => review.failureSignature === failureDecision.failureSignature).length;
    if ((repeated + 1 >= limit || sameError + 1 >= limit * 2) && failureDecision.decision === "continue") {
      failureDecision.decision = "change_approach"; task.strategy = `recovery-${attempt.n}`;
      failureDecision.nextStep = `${repeated + 1 >= limit ? "Тот же сбой без изменения результата" : "Тот же сбой повторяется, хотя файлы меняются"}: требуется другая стратегия (${task.strategy}), новая диагностика или другой разрешённый исполнитель.`;
      if (this.hasUsableAlternativeExecutor(task, adapter.id)) task.excludedExecutors[adapter.id] = "Повтор технического сбоя без прогресса";
    }
    await this.saveReview(task, failureDecision);
    if (task.pauseRequestedAt) { task.reviewPending = true; await this.setState(task, "paused", "Приостановлена после этапа исполнителя."); return; }
    if (!(await this.reconcileEffects(task)) || task.spec.permissions?.network && !task.effects?.length && !provenNoExternalEffects(task)) { task.reviewPending = true; await this.setState(task, "unknown_outcome", "Исполнитель прерван после разрешённых внешних действий; сначала восстановить их состояние, без повторного запуска."); return; }

    if (attempt.changedFiles.length && task.spec.onPartial === "block") {
      // Explicit opt-in by the delegator only: keep half-done files for its own decision.
      await this.block(task, "owner_decision", `${adapter.label}: ${failureLabel(failure)} после частичных изменений (${attempt.changedFiles.slice(0, 8).join(", ")}); поручитель запросил ручное решение (onPartial: block).`, "partial");
      return;
    }
    if (task.spec.dispatch === "manual") {
      // D-28 and D-31: never another executor or model; the same one goes on by itself when its quota is back or after a break.
      this.deps.locks.releaseOwner(task.id); task.lockKeys = [];
      const broke = `${adapter.label}: ${failureLabel(failure)} — ${outcome.message.slice(0, 600)}`;
      const stop = await this.continueManual(task, broke, { retry: !["quota_exhausted", "rate_limited"].includes(failure), sameDefect: NOT_A_TRY.has(failure) ? 0 : repeated });
      if (stop) await this.holdManual(task, `${broke}${attempt.changedFiles.length ? ` Изменены файлы (${attempt.changedFiles.length}).` : ""} Дальше сама не продолжаю: ${stop}.`);
      return;
    }
    if (attempt.changedFiles.length) {
      // D-03: external effects are already reconciled above, so the next attempt continues from the current files.
      task.spec.onPartial = "continue";
      task.nextStep = `Продолжить с текущего состояния: прошлая попытка (${adapter.label}) оборвалась (${failureLabel(failure)}) после изменений в ${attempt.changedFiles.slice(0, 8).join(", ")}. Сначала прочитать их и не начинать заново.`;
      await this.event(task, "partial_continue", task.nextStep, { changedFiles: attempt.changedFiles.slice(0, 100) });
    }
    this.deps.locks.releaseOwner(task.id);
    task.lockKeys = [];
    if (["quota_exhausted", "rate_limited", "auth", "model_unavailable"].includes(failure)) {
      task.excludedExecutors[adapter.id] = `${failureLabel(failure)} в попытке ${attempt.n}`;
      await this.setState(task, "queued", `${adapter.label}: ${failureLabel(failure)}; процесс завершён, изменений нет — ищу другого исполнителя в пределах бюджета.`, "fallback");
      await this.recordWaiting(task);
      return;
    }
    if ((failure === "network" || failure === "timeout" || failure === "process") && consecutiveTechnicalFailures(task.attempts) < (task.spec.retry?.maxAttempts ?? 4)) {
      await this.setState(task, "queued", `${adapter.label}: ${failureLabel(failure)}; изменений нет, процесс завершён — повтор после паузы.`, "retry");
      task.nextAttemptAt = this.retryAt(task); await this.deps.store.saveTask(task);
      return;
    }
    await this.finish(task, "failed", `${adapter.label}: ${failureLabel(failure)} — ${outcome.message.slice(0, 300)}`);
  }

  private async runVerification(task: AgentTask): Promise<void> {
    if (this.verifying.has(task.id) || task.cancelRequestedAt || TERMINAL_STATES.has(task.state) && task.state !== "failed") return;
    task.contract ??= contractFor(task.spec); task.reviewPending = true;
    const manualSince = task.spec.dispatch === "manual" ? task.handoff?.dispatches.at(-1)?.requestedAt : undefined;
    if (!manualSince && this.timeLeftMs(task).ms <= 0
      || (task.reviewRuns ?? []).filter(run => run.purpose !== "goldfish" && (!manualSince || run.startedAt >= manualSince)).length >= (task.spec.review?.maxRuns ?? 12)) { await this.blockBudget(task, "Исчерпан бюджет времени или запусков Приёмщика; результат не принят."); return; }
    if (task.pauseRequestedAt) { await this.setState(task, "paused", "Приостановлена перед проверкой."); return; }
    // Separate claim processing from execution, including when the previous session crashed.
    const controller = new AbortController(); this.verifying.set(task.id, controller);
    const deadline = setTimeout(() => controller.abort(), task.spec.dispatch === "manual" ? MANUAL_REVIEW_MS : Math.max(1000, this.timeLeftMs(task).ms));
    const lock = this.deps.locks.tryAcquire(task.workdir ? [workspaceLockKey(task.workdir)] : [], { taskId: task.id, agentId: `acceptor:${task.id}` });
    if (!lock.ok) { clearTimeout(deadline); this.verifying.delete(task.id); task.nextAttemptAt = this.retryAt(task); await this.setState(task, "awaiting_verification", "Приёмщик ждёт блокировку рабочей папки."); return; }
    try {
      for (const run of task.reviewRuns ?? []) if (!run.endedAt && run.pid && await this.alive(run.pid, run.pidImage)) { if (run.leaseId) this.deps.dispatcher.heartbeat(run.leaseId); task.nextAttemptAt = this.retryAt(task); await this.setState(task, "awaiting_verification", `Проверяющий процесс ${run.pid} ещё работает после потери связи; второй не запускается.`); return; }
      for (const run of task.reviewRuns ?? []) if (!run.endedAt && (run.pid || !run.leaseId || !this.deps.dispatcher.get(run.leaseId))) { if (run.leaseId) this.deps.dispatcher.release(run.leaseId); run.endedAt = this.iso(); run.outcome = "unknown"; }
      if (task.reviewRuns?.some(run => !run.endedAt && !run.pid && run.leaseId && this.deps.dispatcher.get(run.leaseId))) { task.nextAttemptAt = this.retryAt(task, 30000); await this.setState(task, "awaiting_verification", "После потери связи проверяющей модели исход генерации ещё сверяется по ресурсу; второй запуск запрещён."); return; }
      if (task.attempts.length && !(await this.planOwnProof(task))) return;
      if (controller.signal.aborted) return;
      const checks = task.spec.checks ?? [];
      await this.setState(task, "awaiting_verification", `Приёмщик: независимо проверяю ${checks.length} условий и ${task.contract.criteria.length} критериев.`, "verification");
      const results = [];
      const sourcesBefore = task.spec.foreman ? await proofSnapshot(task, true) : undefined;
      const admission = await this.deps.dispatcher.acquire({ class: "light", cpuSlots: 1, ramMiB: 256, holder: task.id, agentId: `acceptor:${task.id}`, origin: "agent", purpose: `Приёмщик · ${task.id} · независимые проверки`, ttlMs: 300000 });
      if (!admission.granted) { task.nextAttemptAt = this.retryAt(task, 30000); await this.saveReview(task, makeReview(task, [], "wait_resource", admission.reason, "Дождаться ресурсов для независимой проверки.", this.iso())); return; }
      const verificationHeartbeat = setInterval(() => this.deps.dispatcher.heartbeat(admission.lease.id), 30000); verificationHeartbeat.unref?.();
      try {
        if (task.proof?.packages.length && !task.proof.prepared && task.workdir) {
          // Bounded by MAX_PREPARE_ATTEMPTS; the saved patch is not touched.
          let ready: Preparation = { ok: false, needsNetwork: false, detail: "" };
          while (!ready.ok && !ready.needsNetwork && task.proof.prepAttempts < MAX_PREPARE_ATTEMPTS && !controller.signal.aborted) {
            task.proof.prepAttempts += 1;
            await this.setState(task, "awaiting_verification", "Готовлю окружение рабочей копии для проверки. Исполнитель не запускается.", "proof_preparing", { attempt: task.proof.prepAttempts });
            ready = await (this.deps.prepareProof ?? prepareEnvironment)(task.workdir, task.proof.packages, { allowNetwork: task.proof.allowNetwork, signal: controller.signal });
          }
          if (controller.signal.aborted) return;
          if (!ready.ok) {
            await this.holdProof(task, "missing_dependencies", ready.needsNetwork ? "Нужных пакетов нет в локальном хранилище. Разрешить один раз скачать их по lock-файлу этой копии?" : `Подготовить рабочую копию не удалось за ${task.proof.prepAttempts} попытки: ${ready.detail.slice(-700)}`, ready.needsNetwork ? "allow_network" : "recheck");
            return;
          }
          task.proof.prepared = this.iso();
          // The preparation is over: its words must not hang over the minutes the tests and the judge take.
          await this.setState(task, "awaiting_verification", "Окружение готово. Идут проверки, затем результат читает судья: это несколько минут.", "proof_prepared", { detail: ready.detail });
        }
        for (const check of checks) { if (controller.signal.aborted) return; results.push(await this.check(task, check, controller.signal)); }
      }
      finally { clearInterval(verificationHeartbeat); this.deps.dispatcher.release(admission.lease.id); }
      const waiting = results.find(result => result.wait);
      if (waiting) {
        task.nextAttemptAt = this.retryAt(task, 60000);
        await this.saveReview(task, makeReview(task, [], "wait_resource", waiting.wait!, "Дождаться независимых рецензентов; исполнитель повторно не запускается.", this.iso()));
        await this.setState(task, "awaiting_verification", waiting.detail, "review_waiting", { waitingFor: "resource" }); return;
      }
      // A command that never ran says nothing about the implementation.
      const silent = task.proof?.criteria.length ? results.slice(task.proof.from).find(result => !result.ok && result.check.type === "command" && /^Команда не запустилась|\[timeout \d+ ms\]/.test(result.detail)) : undefined;
      if (silent) { await this.holdProof(task, "not_run", `${describeCheck(silent.check)}: ${silent.detail.slice(-500)}`, "recheck"); return; }
      const proofAfterChecks = task.spec.foreman ? await proofSnapshot(task) : undefined;
      if (task.result) task.result.checks = results;
      else task.result = { summary: "Исход восстановлен по независимым проверкам.", executor: task.executor ?? "unknown", changedFiles: task.attempts.at(-1)?.changedFiles ?? [], checks: results, workdir: task.workdir, cost: { tier: this.adapter(task.executor)?.profile.costTier ?? "local", providerCost: 0, note: "" } };
      const evidence = evidenceFor(task, results, this.iso());
      let verdicts = machineVerdicts(task, evidence, this.now());
      // Keep fresh observations in the review input. Only defer a duplicate batch
      // until we know whether the reviewer will actually run or keep waiting.
      let repeated = matchingWait(task, evidence, verdicts);
      if (!repeated) (task.evidence ??= []).push(...evidence);
      const retainFresh = () => {
        if (!repeated) return;
        (task.evidence ??= []).push(...evidence);
        repeated = undefined;
      };
      const required = (id: string) => task.contract!.criteria.find(c => c.id === id)?.required !== false;
      const missing = () => verdicts.filter(v => required(v.criterionId) && v.status === "missing");
      let modelDecision: "accept" | "continue" | "escalate" | "blocked" | "owner_action" | undefined;
      let modelOwnerReason: OwnerReason | undefined;
      let show: { files?: string[]; tests?: string[] } | undefined;
      let reason = "", nextStep = "", reviewer: import("./types").AcceptanceReview["reviewer"];
      // Deterministic failure is decisive; an LLM cannot override it or waive a criterion.
      if (!missing().length && (task.contract.criteria.some(c => c.review === "model") || task.spec.review?.forceStrong)) {
        const level = task.spec.review?.forceStrong || task.reviews?.some(r => r.decision === "change_approach") || await this.deps.reviewer?.ownerChose?.() ? "strong" : "local";
        // A finished result must always get its independent check: the work is already spent, and blocking it
        // on the chain's step ceiling turns a technical limit into an owner question (D-03). Each task keeps a small
        // reserve of strong reviews beyond the ceiling; the subscription's own quota still decides availability.
        const strongReviewsUsed = (task.reviewRuns ?? []).filter(run => run.level === "strong" && run.purpose !== "goldfish").length;
        const reviewReserve = Math.max(0, REVIEW_RESERVE - strongReviewsUsed);
        const subscriptionRunsLeft = () => { const chain = this.chainBudget(task.chain.rootTaskId).subscriptionRunsLeft; if (chain === Number.POSITIVE_INFINITY) return chain; const budget = this.budgetUsage(task); return Math.max(reviewReserve, Math.min(chain, budget.subscriptionRunsLimit - budget.subscriptionRunsUsed)); };
        // D-20: when every subscription reviewer is closed, API reviewers of another family than the executor's.
        const worker = task.attempts.at(-1), apiReviewers = this.deps.goldfish ? () => this.deps.goldfish!.apiReviewers(worker && worker.executor !== "external" ? modelFamily(worker.executor, worker.model) : undefined) : undefined;
        const save = () => {
          retainFresh(); // A real reviewer run must have its own durable evidence IDs.
          return this.deps.store.saveTask(task);
        };
        let assessment = this.deps.reviewer ? await this.deps.reviewer.review({ task, evidence, verdicts, level, signal: controller.signal, save, subscriptionRunsLeft, apiReviewers }) : { status: "waiting" as const, reason: "Проверяющая модель не подключена; задача сохранена, требуется доступная модель или независимая проверка владельцем." };
        if (controller.signal.aborted) return;
        // D-03: no local model at all is not a reason to wait; only a busy GPU (resourceWait) is.
        const noLocalReviewer = assessment.status === "waiting" && !assessment.resourceWait;
        if (level === "local" && (assessment.status === "error" || noLocalReviewer || assessment.status === "reviewed" && assessment.review.decision === "escalate")) {
          await this.event(task, "review_escalation", assessment.status === "reviewed" ? assessment.review.reason : assessment.reason);
          assessment = this.deps.reviewer ? await this.deps.reviewer.review({ task, evidence, verdicts, level: "strong", signal: controller.signal, save, subscriptionRunsLeft, apiReviewers }) : assessment;
        }
        if (controller.signal.aborted) return;
        if (assessment.status !== "reviewed") {
          if(assessment.status==="waiting" && subscriptionRunsLeft()<=0 && /бюджет подписочных/i.test(assessment.reason)) {
            retainFresh();
            if (await this.reallocateSubscriptionRuns(task, "нужен подписочный шаг для независимой проверки")) {
              task.nextAttemptAt = this.retryAt(task, 1000); await this.setState(task, "awaiting_verification", "Запас подписочных шагов расширен; проверка продолжится.", "review_waiting"); return;
            }
            await this.saveReview(task,makeReview(task,verdicts,"blocked",assessment.reason,"Сохранить результат; повторное исполнение не разрешено.",this.iso()));
            await this.blockBudget(task,"Достигнут потолок подписочных шагов владельца для обязательной независимой проверки; результат не принят.");return;
          }
          // Nobody but the owner can add runs, so a manual task must not wait in silence for him to guess it.
          if (task.spec.dispatch === "manual" && assessment.status === "waiting" && /^Бюджет запусков/.test(assessment.reason)) {
            retainFresh(); await this.holdProof(task, "executor_unavailable", "Судья не дал решения за все разрешённые запуски этой попытки. Повторная проверка начнёт счёт заново, исполнитель не запускается.", "recheck"); return;
          }
          if (assessment.status !== "waiting") retainFresh();
          const decision = makeReview(task, repeated?.criteria ?? verdicts, "wait_resource", assessment.reason, "Дождаться разрешённой проверяющей модели; исполнитель повторно не запускается.", this.iso());
          const waitingFor = "resourceWait" in assessment && assessment.resourceWait ? "resource" : "executor";
          const previous = task.reviews?.at(-1);
          // A reviewer wait makes no new execution attempt, so retryAt alone never backs off.
          // Keep the streak on the single collapsed wait for this result and contract.
          const sameResult = previous?.decision === "wait_resource" && previous.attempt === decision.attempt
            && previous.revision === decision.revision;
          const count = waitingFor === "executor" ? 1 + (sameResult ? previous.executorWaitCount ?? 0 : 0) : 0;
          const interval = Math.min(REVIEW_RECHECK_MAX_MS, 30_000 * 2 ** Math.min(4, Math.max(0, count - 1)));
          task.nextAttemptAt = this.retryAt(task, interval);
          await this.saveReview(task, count ? { ...decision, executorWaitCount: count } : decision);
          await this.setState(task, "awaiting_verification", assessment.reason, "review_waiting", { waitingFor }); return;
        }
        retainFresh();
        verdicts = mergeModelVerdicts(task, verdicts, assessment.review, evidence);
        reviewer = assessment.reviewer; modelDecision = assessment.review.decision; reason = assessment.review.reason; nextStep = assessment.review.nextStep;
        show = assessment.review.show;
        if (reviewer?.level === "strong") {
          const before = verdicts; verdicts = await this.rememberConfirmed(task, verdicts);
          // Every criterion was confirmed by the judge about these very files, only not in one reading.
          if (verdicts !== before && modelDecision === "continue" && verdicts.every(v => !required(v.criterionId) || v.status === "confirmed")) {
            modelDecision = "accept"; reason = `Судья подтвердил каждый критерий на одном и том же неизменённом результате, за несколько просмотров. ${reason}`.slice(0, 3900);
          }
        }
        const claimed = (assessment.review as { ownerReason?: string }).ownerReason;
        modelOwnerReason = claimed && (OWNER_REASONS as readonly string[]).includes(claimed) ? claimed as OwnerReason : undefined;
      }
      if (controller.signal.aborted || task.cancelRequestedAt) return;
      retainFresh();
      const unconfirmed = verdicts.filter(v => required(v.criterionId) && v.status !== "confirmed");
      if (!unconfirmed.length && (!modelDecision || modelDecision === "accept")) {
        if (sourcesBefore && (JSON.stringify(sourcesBefore) !== JSON.stringify(await proofSnapshot(task, true)) || JSON.stringify(proofAfterChecks) !== JSON.stringify(await proofSnapshot(task)))) {
          task.nextAttemptAt = this.retryAt(task, 30000);
          await this.setState(task, "awaiting_verification", "Foreman: исходники изменились во время проверки; нужна новая проверка.", "foreman_stale"); return;
        }
        if (!(await this.reconcileEffects(task))) { await this.saveReview(task, makeReview(task, verdicts, "blocked", "Критерии прошли, но исход внешнего действия ещё неизвестен.", "Восстановить журнал внешних действий.", this.iso())); await this.setState(task, "unknown_outcome", "Исход внешнего действия неизвестен."); return; }
        if (task.proof) task.proof.obstacle = undefined;
        const review = makeReview(task, verdicts, "accept", reason || `Все обязательные критерии независимо подтверждены (${verdicts.length}); все проверки прошли.`, "Задача принята.", this.iso()); review.reviewer = reviewer;
        await this.saveReview(task, review); task.reviewPending = false;
        if (task.spec.foreman) task.foreman = { ...task.foreman, status: "current", checkedAt: this.iso(), nextCheckAt: new Date(this.now() + (task.spec.foreman.regressionIntervalMs ?? 60000)).toISOString(), fingerprint: proofFingerprint(proofAfterChecks ?? {}, results), regressions: task.foreman?.regressions ?? 0, acceptedReviewId: review.id };
        if (task.executor && !task.callerExecution) this.deps.ledger.recordSuccess(task.executor, { verified: true });
        await this.finish(task, "verified", review.reason);
        void Promise.resolve().then(() => this.deps.onAccepted?.(task)).catch(() => undefined);
        try { await this.adapter(task.executor)?.accepted?.(task); this.probedAt = 0; this.kick(); }
        catch (error) { await this.event(task, "capability_proof_error", `Задача принята, но пригодность исполнителя не обновлена: ${error instanceof Error ? error.message : String(error)}`); }
        return;
      }
      if (reviewer?.level === "strong" && !["blocked", "owner_action"].includes(modelDecision ?? "") && await this.showToJudge(task, show, unconfirmed)) return;
      reason ||= unconfirmed.map(v => `${v.criterionId}: ${v.reason}`).join("; ").slice(0, 3000);
      nextStep ||= `Продолжить исходное поручение. Исправить и подтвердить: ${unconfirmed.map(v => `${v.criterionId} — ${v.reason}`).join("; ")}`;
      // D-03: the owner is asked only with one of the four allowed reasons; "can't do it this way" is a change of approach.
      const modelStops = modelDecision === "blocked" || modelDecision === "owner_action";
      const unverifiable = unconfirmed.some(v => v.status === "unverifiable" && task.contract!.criteria.find(c => c.id === v.criterionId)?.review === "unverifiable");
      let ownerReason: OwnerReason | undefined = modelStops && modelOwnerReason ? modelOwnerReason : unverifiable ? "unobtainable_info" : undefined;
      let decision: import("./types").AcceptorDecision = ownerReason ? (modelStops ? modelDecision as "blocked" | "owner_action" : "owner_action") : modelStops ? "change_approach" : "continue";
      if (modelStops && !ownerReason) await this.event(task, "owner_reason_missing", `Приёмщик предложил остановку без допустимой причины для владельца; меняю способ. ${reason}`.slice(0, 1000));
      const review = makeReview(task, verdicts, decision, reason, nextStep, this.iso()); review.reviewer = reviewer;
      if (task.proof) {
        const failed = results.filter(result => !result.ok);
        const code: ProofObstacleCode = failed.length || modelDecision === "continue" && unconfirmed.some(v => v.status === "missing") ? "defect" : "insufficient_evidence";
        task.proof.obstacle = { code, text: (failed.length ? failed.map(result => `${describeCheck(result.check)}: ${result.detail.slice(-400)}`).join("\n") : unconfirmed.map(v => `${task.contract!.criteria.find(c => c.id === v.criterionId)?.description.slice(0, 160)}: ${v.reason}`).join("\n")).slice(0, 1500), action: "recheck", at: this.iso() };
      }
      // D-33: the work is done and what is left can be seen only live. Another run of the executor cannot show it.
      if (reviewer?.level === "strong" && (!modelStops || !modelOwnerReason || modelOwnerReason === "owner_decision" || modelOwnerReason === "unobtainable_info") && onlyLiveLeft(task, unconfirmed) && await this.reconcileEffects(task)) {
        review.decision = "owner_action"; task.reviewPending = false; task.nextStep = nextStep;
        const left = `Подтверждено ${verdicts.length - unconfirmed.length} из ${verdicts.length}. Остальное видно только вживую:\n${nextStep}`.slice(0, 1500);
        task.proof ??= { attempt: task.attempts.at(-1)?.n ?? 0, at: this.iso(), from: task.spec.checks?.length ?? 0, criteria: [], labels: [], omitted: [], packages: [], prepAttempts: 0 };
        task.proof.obstacle = { code: "needs_live", text: left, at: this.iso() };
        // After a restart in the middle of a run the dispatch still looks open and would forbid returning the task to work.
        const open = activeDispatch(task); if (open) { open.state = "finished"; open.endedAt ??= task.attempts.at(-1)?.endedAt ?? this.iso(); }
        await this.saveReview(task, review);
        await this.setState(task, "paused", left, "live_check_left", { criteria: unconfirmed.map(v => v.criterionId) });
        return;
      }
      const previous = (task.reviews ?? []).filter(r => r.decision === "continue" || r.decision === "change_approach");
      const unchanged = previous.filter(r => r.failureSignature === review.failureSignature && r.resultFingerprint === review.resultFingerprint).length;
      if (!ownerReason && (decision === "change_approach" || unchanged + 1 >= (task.spec.retry?.sameFailureLimit ?? 2) && decision === "continue")) {
        decision = "change_approach"; review.decision = decision;
        task.strategy = `strategy-${previous.filter(r => r.decision === "change_approach").length + 1}`;
        review.nextStep = `Изменить стратегию (${task.strategy}): повтор без новых данных или изменения результата запрещён. Сначала выяснить причину и получить новое доказательство. ${nextStep}`;
        // Prefer another suitable executor if one exists; one controlled strategy change is still allowed with a single executor.
        if (task.spec.dispatch !== "manual" && this.hasUsableAlternativeExecutor(task, task.executor)) { task.excludedExecutors[task.executor!] = "Повтор без прогресса; требуется другой исполнитель"; task.spec.executor = "auto"; }
      }
      // D-03: the limit is on repeating a useless way. A tool that now refuses identically is a broken tool or
      // missing environment even when it worked earlier: neither a new approach nor a stronger model gets past it.
      const wall = ownerReason ? undefined : toolWall(task.attempts, task.spec.retry?.sameFailureLimit ?? 2);
      if (wall) {
        const lost = wall.workedEarlier ? " Раньше в этой задаче инструмент работал: среда пропала посреди работы (например, закрыт профиль браузера или выключено расширение)." : "";
        review.nextStep = `Остановлено: инструмент ${wall.tool} не работает. Починить инструмент и поставить задачу заново.`;
        await this.saveReview(task, review); task.reviewPending = false;
        await this.event(task, "tool_wall", `Инструмент ${wall.tool} ${wall.attempts} попытки подряд вернул один и тот же отказ и не сработал в этой серии.${lost}`, wall);
        await this.finish(task, "failed", `Инструмент ${wall.tool} ${wall.attempts} попытки подряд вернул один и тот же отказ и не сработал в этой серии: «${wall.error}».${lost} Это поломка инструмента или среды: смена способа или исполнителя её не обходит, новые попытки не запускаются. Нужна починка инструмента, а не решение владельца.`);
        return;
      }
      if (!(await this.reconcileEffects(task)) || task.spec.permissions?.network && !task.effects?.length && !provenNoExternalEffects(task)) { review.decision = "blocked"; review.nextStep = "Сначала восстановить исход внешних действий; неизвестный результат запрещает повтор."; await this.saveReview(task, review); await this.setState(task, "unknown_outcome", review.nextStep); return; }
      await this.saveReview(task, review);
      if (ownerReason) { task.reviewPending = false; await this.block(task, ownerReason, `${review.reason} ${review.nextStep}`, "acceptor_blocked"); return; }
      if (task.callerExecution || isLegacyChatgptBrowserTask(task)) {
        task.reviewPending = false;
        await this.finish(task, "failed", `Приёмщик не подтвердил интерактивное поручение: ${review.reason}`);
        return;
      }
      if (task.spec.dispatch === "manual") {
        // D-31: the remarks go back to the executor and model the owner chose. He is needed only when that stops helping.
        task.reviewPending = false; task.nextStep = review.nextStep;
        const stop = await this.continueManual(task, `Приёмщик вернул в работу: ${review.reason.slice(0, 1200)}`, { sameDefect: unchanged });
        if (stop) await this.holdManual(task, `Приёмщик не подтвердил результат: ${review.reason.slice(0, 1200)} Следующий шаг: ${review.nextStep.slice(0, 800)} Дальше сама не продолжаю: ${stop}.`);
        return;
      }
      if (this.attemptsOnStrategy(task) >= this.attemptCap(task)) {
        task.reviewPending = false;
        if (!(await this.rotateStrategy(task, `исчерпаны попытки способа ${task.strategy ?? "approach-1"}; не подтверждено: ${review.reason}`.slice(0, 1500)))) { await this.giveUp(task, review.reason.slice(0, 1500)); return; }
      }
      task.reviewPending = false; task.spec.onPartial = "continue"; task.nextAttemptAt = this.retryAt(task);
      await this.setState(task, "queued", `Приёмщик вернул в работу: ${task.nextStep ?? review.nextStep}`, "acceptor_continue");
      this.kick();
    } finally {
      clearTimeout(deadline);
      this.verifying.delete(task.id); this.deps.locks.releaseOwner(task.id); task.lockKeys = [];
      // finish(verified) already recorded the acceptance; a pause or an aborted deadline that lands while this loop is
      // unwinding must not demote it (22.11.2026: the stage check saw paused and then failed instead of verified).
      // pause() of a verified Foreman task only stops monitoring and keeps the acceptance.
      if (task.state !== "verified") {
        if (task.pauseRequestedAt && !task.cancelRequestedAt) await this.setState(task, "paused", "Приостановлена между этапами проверки.");
        else if (controller.signal.aborted && !task.cancelRequestedAt && !this.closed) await this.blockBudget(task, "Истёк общий бюджет времени Приёмщика; результат не принят.");
      }
    }
  }

  private async check(task: AgentTask, check: NonNullable<TaskSpec["checks"]>[number], signal?: AbortSignal) {
    if(check.type==="task_verified"){
      const child=this.tasks.get(check.taskId),related=Boolean(child&&child.chain.parentTaskId===task.id&&child.chain.rootTaskId===task.chain.rootTaskId);
      const acceptedIds=new Set(child?.reviews?.at(-1)?.evidenceIds??[]),acceptedEvidence=child?.evidence?.filter(e=>acceptedIds.has(e.id)&&e.revision===child.contract?.revision&&e.attempt===child.attempts.at(-1)?.n)??[];
      const index=task.spec.checks?.indexOf(check)??-1,ages=task.contract?.criteria.filter(c=>c.checkIndexes?.includes(index)).map(c=>c.maxAgeMs??300000)??[],maxAge=ages.length?Math.min(...ages):300000;
      const fresh=acceptedEvidence.length>0&&acceptedEvidence.every(e=>e.ok&&this.now()-Date.parse(e.observedAt)<=maxAge),ok=related&&child?.state==="verified"&&fresh;
      const content=JSON.stringify({child:related?{id:child!.id,state:child!.state,reason:child!.reason,finishedAt:child!.finishedAt,summary:child!.result?.summary.slice(0,6000),actualModel:child!.attempts.at(-1)?.model,imageViews:child!.attempts.flatMap(a=>a.toolCalls??[]).filter(c=>c.tool==="view_image").map(c=>({source:c.result,arguments:c.arguments,ok:c.ok})),criteria:child!.reviews?.at(-1)?.criteria,evidence:acceptedEvidence.map(e=>({id:e.id,source:e.source,observedAt:e.observedAt,ok:e.ok,detail:e.detail,content:e.content?.slice(0,2000)}))}:null,note:"Only fresh evidence cited by the current acceptance of a direct child in this chain is valid; no executor permissions or budget are granted."});
      return {check,ok,detail:ok?"Прямая подзадача принята; её текущие доказательства свежие, общий бюджет сохранён.":related&&child?.state==="verified"&&!fresh?"Доказательства принятой подзадачи устарели; перепроверить её источники без повторного исполнения.":"Прямая подзадача той же цепочки ещё не принята либо не принадлежит этому поручению.",content:content.slice(0,12000),truncated:content.length>12000,source:"SnarkRoute:verified-child-evidence",observedAt:this.iso(),durationMs:0};
    }
    if (check.type === "acceptor_cycle") {
      const current = task.attempts.at(-1)!, prior = task.reviews?.find(review => ["continue", "change_approach"].includes(review.decision) && review.attempt < current.n && review.criteria.some(c => c.status !== "confirmed"));
      const ok = Boolean(prior && Date.parse(current.startedAt) >= Date.parse(prior.at));
      return { check, ok, detail: ok ? "Сервер сохранил отклонение неполного результата и последующую автоматически запущенную попытку." : "Предыдущего отклонения с новым исполнением пока нет.", content: JSON.stringify({ previousDecision: prior, currentAttempt: { n: current.n, startedAt: current.startedAt, executor: current.executor } }), source: "SnarkRoute:durable-task-history", observedAt: this.iso(), durationMs: 0 };
    }
    if (check.type === "tool_scope") {
      const calls = task.attempts.flatMap(a => a.toolCalls ?? []), unexpected = calls.filter(call => !check.allowed.includes(call.tool));
      const boundedBuzha = task.agentId === "app:buzha" && task.spec.actor === "buzha" && task.attempts.every(a => a.executor.startsWith("buzha_"));
      return { check, ok: unexpected.length === 0, detail: unexpected.length ? "Есть вызов вне заявленной области." : "Серверный журнал подтверждает имена всех действий внутри инструментального контура; проверка не утверждает состояние других процессов.", content: JSON.stringify({ allowed: check.allowed, boundary: boundedBuzha ? "Buzha structured actions are mediated by trusted server code. Model transport is text-only without native tools. Browser actions use the paired Profile 13 and the existing central SnarkBridge work policy. Protected actions remain refused centrally. A delivered click/upload is not proof of publication or sending. workspace_write only writes this task's local directory. This receipt is generated from server state, not the model report." : "Only the named mediated tools are audited; native executor activity is not covered by this check.", calls: calls.map(c => ({ id: c.id, at: c.at, tool: c.tool, arguments: c.arguments, ok: c.ok })) }), source: "SnarkRoute:server-mediated-tool-receipts", observedAt: this.iso(), durationMs: 0 };
    }
    if (check.type === "goldfish_review") return this.deps.goldfish ? this.deps.goldfish.check(task, check, signal ?? new AbortController().signal, () => this.deps.store.saveTask(task)) : { check, ok: false, detail: "Сервис ревью Goldfish не подключён.", wait: "сервис ревью Goldfish не подключён", source: "SnarkRoute:goldfish-review", durationMs: 0, observedAt: this.iso() };
    if (check.type === "result_format") {
      const started = this.now(), found = await formatFiles(task, check.extensions);
      return { check, ok: found.good.length > 0, detail: found.good.length ? `Формат подтверждён содержимым: ${found.good.slice(0, 10).join(", ")}.` : found.wrong.length ? `Содержимое не соответствует расширению: ${found.wrong.slice(0, 10).join(", ")}.` : `Среди изменённых файлов нет ни одного .${check.extensions.join(", .")}.`,
        content: JSON.stringify(found), source: "SnarkRoute:result-format", observedAt: this.iso(), durationMs: this.now() - started };
    }
    if (check.type === "report") {
      const summary = task.result?.summary ?? "";
      return { check, ok: Boolean(summary.trim()), detail: "Сохранённый ответ исполнителя: сам результат текстового поручения, но не доказательство внешних фактов.", content: summary.slice(0, 12000), truncated: summary.length > 12000, source: "SnarkRoute:saved-result", observedAt: this.iso(), durationMs: 0 };
    }
    if (check.type === "service_state") {
      const content = check.service === "queue"
        ? JSON.stringify([...this.tasks.values()].filter(item => !TERMINAL_STATES.has(item.state)).sort((a, b) => this.effectivePriority(b) - this.effectivePriority(a) || a.createdAt.localeCompare(b.createdAt)).map((item, index) => ({ order: index + 1, id: item.id, title: item.title, state: item.state, priority: item.priority, after: item.dependsOn ?? [] })))
        : await this.deps.serviceState?.(check.service).catch(error => `Ошибка чтения: ${String(error)}`);
      const ok = content !== undefined && !content.startsWith("Ошибка чтения");
      return { check, ok, detail: ok ? "Прочитано фактическое состояние сервиса." : content ?? "Чтение этого сервиса не подключено.", content: content?.slice(0, 12000), truncated: (content?.length ?? 0) > 12000, source: `SnarkRoute:state:${check.service}`, observedAt: this.iso(), durationMs: 0 };
    }
    if (check.type === "live" || check.type === "named_code") {
      const started = this.now(), probes = await import("./live-probes"), workdir = task.workdir!;
      const read = check.type === "named_code" ? probes.readNamedCode(workdir, task.result?.summary ?? "")
        : check.probe === "launcher_page" ? probes.readLauncherPages(workdir, check.files, (await import("./proof-plan")).isolatedEnv(), signal)
          : check.probe === "knowledge_graph" ? probes.readKnowledgeGraph(workdir, check.files) : within(this.deps.liveState?.(check.probe), 45_000);
      const content = await Promise.resolve(read).catch(error => JSON.stringify({ notRead: String(error).slice(0, 500) })) ?? JSON.stringify({ notRead: "Это чтение здесь не подключено." });
      // Reading is always finished; what could not be read is said in the text and proves nothing either way.
      return { check, ok: true, detail: check.type === "named_code" ? "Прочитаны места кода, названные в отчёте." : `Живое наблюдение: ${probes.LIVE_PROBE_LABELS[check.probe]}.`, content: content.slice(0, 12000), truncated: content.length > 12000, source: `SnarkRoute:live:${check.type === "live" ? check.probe : "named-code"}`, observedAt: this.iso(), durationMs: this.now() - started };
    }
    if (check.type === "tool_observations") return this.deps.toolObservations ? this.deps.toolObservations(task) : { check, ok: false, detail: "Транспорт независимого наблюдения инструментов не подключён.", source: "actor-tool-observations", durationMs: 0, observedAt: this.iso() };
    if (check.type === "tool" || check.type === "tool_used") {
      const observedAt = this.iso(), source = `agent-tool:${check.tool}`;
      if (!task.spec.tools?.includes(check.tool)) return { check, ok: false, detail: "Инструмент не разрешён контрактом.", durationMs: 0, observedAt, source };
      if (check.type === "tool_used") {
        const candidates = check.effectKey ? task.attempts.flatMap(attempt => attempt.toolCalls ?? []) : task.attempts.at(-1)?.toolCalls ?? [];
        const calls = candidates.filter(call => call.tool === check.tool && call.ok && (!check.effectKey || call.effectKey === check.effectKey));
        return { check, ok: calls.length > 0, detail: calls.length ? "Фактический вызов и ответ инструмента сохранены сервером." : "В этой попытке нет успешного вызова инструмента.", content: JSON.stringify(calls), durationMs: 0, observedAt, source };
      }
      return this.deps.toolCheck ? this.deps.toolCheck(task, check) : { check, ok: false, detail: "Разрешённый транспорт проверки инструмента недоступен.", durationMs: 0, observedAt, source };
    }
    if (check.type === "browser_read") {
      const started = this.now();
      const { verifyBrowserResult } = await import("../services/snarkbrowser/verify");
      const ok = task.spec.permissions?.network === true && !signal?.aborted && await verifyBrowserResult(task.id, check);
      return { check, ok, detail: ok ? "Свежее чтение SnarkBrowser подтвердило условие." : "Свежее чтение SnarkBrowser не подтвердило условие.",
        source: "SnarkRoute:browser-read", durationMs: this.now() - started, observedAt: this.iso() };
    }
    if (check.type === "command" && task.spec.permissions?.shell === "none" || check.type === "http" && !task.spec.permissions?.network) return { check, ok: false, detail: "Проверка требует полномочий, отсутствующих в контракте.", durationMs: 0, observedAt: this.iso(), source: JSON.stringify(check) };
    return runCheck(check, task.workdir, signal);
  }
  private retryAt(task: AgentTask, minimum = 0): string { return new Date(this.now() + Math.max(minimum, Math.min((task.spec.retry?.delayMs ?? 2000) * 2 ** Math.min(task.attempts.length - 1, 8), task.spec.retry?.maxDelayMs ?? 60000))).toISOString(); }
  private async saveReview(task: AgentTask, review: import("./types").AcceptanceReview): Promise<void> {
    // Consecutive waits (quota %, RAM, the owner's GPU) collapse into one current entry; each is still in the event log.
    const reviews = (task.reviews ??= []);
    if (review.decision === "wait_resource" && reviews.at(-1)?.decision === "wait_resource") reviews[reviews.length - 1] = review;
    else reviews.push(review);
    observeModelSelectionReview(task, review);
    task.nextStep = review.nextStep;
    await this.persist(task, "acceptor_decision", `Приёмщик: ${review.decision} — ${review.reason}`, { review });
  }
  /** Only the owner's own ceilings stop a task here (owner_decision); paid envelopes would be needs_money (stage E4). */
  private async blockBudget(task: AgentTask, reason: string, ownerReason: OwnerReason = "owner_decision"): Promise<void> {
    // Per-task technical limits are not owner decisions for autonomous agents.
    // Preserve spend caps and retry guards: fail with a diagnosis, never silently refill.
    if (ownerReason === "owner_decision" && task.agentId !== "owner") {
      await this.giveUp(task, `Технический бюджет задачи исчерпан: ${reason}`);
      return;
    }
    task.reviewPending = false;
    await this.saveReview(task, makeReview(task, task.reviews?.at(-1)?.criteria ?? [], "blocked", reason, ownerReason === "needs_money" ? "Нужно решение о деньгах: расширить общий бюджет подписочных шагов; задача не выполнена." : "Поручителю нужно пересмотреть бюджет времени или ресурсов; задача не выполнена.", this.iso()));
    await this.block(task, ownerReason, reason, "budget");
  }
  /**
   * C4 (D-03): subscription runs are a flat-fee quota, not money. When a task or its chain runs out of its
   * allocation while the quota ledger still has a usable subscription executor, the allocation grows by
   * itself up to the owner's ceiling (policy.chainBudget.subscriptionRuns). Only that ceiling is the owner's.
   */
  private async reallocateSubscriptionRuns(task: AgentTask, why: string): Promise<boolean> {
    const root = this.tasks.get(task.chain.rootTaskId) ?? task;
    const policy = root.budgetPolicyId ? this.deps.registry.policy(root.budgetPolicyId) : this.deps.registry.policyForAgent(root.agentId);
    // D-14: agent chains have no run-count ceiling; the quota ledger (5-hour/weekly thresholds) alone stops automatic
    // work, and repeats are limited per approach (retry.maxAttempts). Only the owner's own tasks keep a count ceiling.
    const ceiling = root.agentId === "owner" ? Math.min(SUBSCRIPTION_RUNS_MAX, policy.chainBudget.subscriptionRuns) : Number.POSITIVE_INFINITY;
    const quotaOpen = this.rank(task).some(candidate => candidate.suitable && candidate.tier === "subscription" && this.deps.ledger.availability(candidate.executorId, candidate.tier).usable);
    if (!quotaOpen) return false;
    const chain = this.chainBudget(root.id);
    const grow = async (target: AgentTask, current: number, used: number, scope: string) => {
      const next = Math.min(ceiling, Math.max(used + 1, current + Math.max(2, Math.ceil(current / 2))));
      if (next <= current) return false;
      const previous = structuredClone(target.spec.budget);
      target.spec.budget = { ...target.spec.budget, subscriptionRuns: next };
      (target.budgetHistory ??= []).push({ at: this.iso(), by: "auto:quota-ledger", reason: `${scope}: ${why}`, previous, next: structuredClone(target.spec.budget), subscriptionRunsUsed: used });
      await this.persist(target, "budget_reallocated", `Подписочные шаги (${scope}): ${current} → ${next} по журналу квот${Number.isFinite(ceiling) ? `, потолок владельца ${ceiling}` : ""}. ${why}`);
      return true;
    };
    let changed = false;
    if (chain.subscriptionRunsLeft <= 0) {
      if (!(await grow(root, chain.limits.subscriptionRuns, chain.subscriptionRunsUsed, "цепочка"))) return false;
      changed = true;
    }
    const own = this.budgetUsage(task);
    if (task.spec.budget?.subscriptionRuns !== undefined && own.subscriptionRunsUsed >= own.subscriptionRunsLimit) {
      const roomInChain = this.chainBudget(root.id).subscriptionRunsLeft;
      if (roomInChain <= 0) return changed;
      changed = (await grow(task, own.subscriptionRunsLimit, own.subscriptionRunsUsed, task.id === root.id ? "задача" : "задача из запаса цепочки")) || changed;
    }
    return changed;
  }
  private async recordWaiting(task: AgentTask): Promise<void> { if (task.reviews?.at(-1)?.decision !== "wait_resource" || task.reviews.at(-1)?.reason !== task.reason) await this.saveReview(task, makeReview(task, task.reviews?.at(-1)?.criteria ?? [], "wait_resource", task.reason, "Дождаться разрешённого исполнителя или ресурса; исходные требования сохранены.", this.iso())); }
  private async recoverVerificationError(task: AgentTask, error: unknown): Promise<void> { if (this.closed || task.cancelRequestedAt || task.state === "verified") return; task.reviewPending = true; task.nextAttemptAt = this.retryAt(task, 30000); await this.setState(task, task.pauseRequestedAt ? "paused" : "awaiting_verification", `Сбой Приёмщика; результат сохранён без приёмки: ${String(error)}`); }

  // ---------------------------------------------------------------- restart recovery

  private async closeInterruptedDispatch(task: AgentTask): Promise<boolean> {
    const d = activeDispatch(task), a = task.attempts.at(-1), r = task.reviews?.at(-1);
    if (task.spec.dispatch !== "manual" || d?.state !== "running" || !a?.endedAt || a.outcome !== "unknown"
      || a.dispatchId !== d.id || d.attemptN !== a.n || !a.pid || a.pid !== d.pid || task.effects?.length
      || r?.attempt !== a.n || !["continue", "owner_action"].includes(r.decision) || !(Date.parse(r.at) >= Date.parse(a.endedAt))
      || task.reviewPending || this.running.has(task.id) || this.watching.has(task.id) || this.verifying.has(task.id)
      || await this.alive(a.pid, a.pidImage)) return false;
    d.state = "failed";
    d.endedAt = a.endedAt;
    d.reason = "Исполнитель остановился. Результат не подтверждён. Перед новым запуском проверь изменения в рабочей папке.";
    task.nextStep = d.reason;
    return true;
  }

  /** D-31: a fresh choice of the owner whose work ended without acceptance and without his own stop. */
  private interruptedManual(task: AgentTask): boolean {
    const last = task.handoff?.dispatches.at(-1), attempt = task.attempts.at(-1), review = task.reviews?.at(-1), asked = task.ownerReviewHistory?.at(-1);
    return task.spec.dispatch === "manual" && task.state === "paused" && !task.pauseRequestedAt && !task.cancelRequestedAt && !task.callerExecution && !this.watching.has(task.id)
      && Boolean(last && ["finished", "failed", "running"].includes(last.state) && !last.stopped && attempt?.endedAt && attempt.dispatchId === last.id && attempt.failureClass !== "cancelled")
      && this.now() - Date.parse(last!.requestedAt) < MANUAL_PICKUP_MS && review?.attempt === attempt!.n && ["continue", "change_approach", "wait_resource"].includes(review.decision)
      && !(asked && Date.parse(asked.at) > Date.parse(last!.requestedAt)) && !["missing_dependencies", "not_run"].includes(task.proof?.obstacle?.code ?? "");
  }

  private async reconcileAfterRestart(): Promise<void> {
    for (const task of this.tasks.values()) {
      if (task.state === "paused" && await this.closeInterruptedDispatch(task)) {
        // What waits for the owner keeps its own text: he needs the list, not the story of the restart.
        const asked = task.reviews?.at(-1)?.decision === "owner_action";
        await this.setState(task, "paused", asked ? task.proof?.obstacle?.text ?? `Судья закончил, решение за тобой. ${task.reviews!.at(-1)!.nextStep}`.slice(0, 1500) : task.handoff!.dispatches.at(-1)!.reason!, "dispatch_reconciled");
      }
      const run = task.attempts.at(-1), queued = task.handoff?.dispatches.at(-1), judged = task.reviews?.at(-1);
      // D-34: the judge only asked to see files, but the task had already been queued for its executor. The unsent dispatch
      // is dropped and the same result is shown to the judge first.
      if (task.state === "paused" && !task.pauseRequestedAt && queued?.state === "scheduled" && queued.auto && !queued.attemptN && task.asked?.attempt === run?.n && task.asked?.rounds === 0 && judged?.attempt === run?.n
        && judged!.criteria.some(item => item.needs === "show") && judged!.criteria.every(item => item.status === "confirmed" || item.needs === "show" || item.needs === "live" || !item.needs && item.status === "unverifiable")) {
        task.handoff!.dispatches.pop(); task.asked!.rounds = 1; dropProofPlan(task); task.reviewPending = true; task.nextAttemptAt = undefined;
        await this.setState(task, "awaiting_verification", "Судье нужно только показать файлы. Собираю их и проверяю снова, исполнитель не запускается.", "judge_asked", { files: task.asked!.files, tests: task.asked!.tests, round: 1 });
        continue;
      }
      if (this.interruptedManual(task) && !(run?.pid && await this.alive(run.pid, run.pidImage))) {
        task.nextStep = task.reviews?.at(-1)?.nextStep ?? task.nextStep;
        await this.continueManual(task, task.reason.replace(/^(Готова к передаче|В очереди)[.:]\s*/, "").slice(0, 1200));
      }
      // A crash can leave the first manifest on disk before the publication check.
      // Never release a running attempt or discard its evidence through this path.
      if (!task.attempts.length && (WAITING_STATES.has(task.state) || task.state === "paused") && this.hasCancelledParent(task)) {
        task.cancelRequestedAt ??= this.iso();
        task.pauseRequestedAt = undefined;
        await this.finish(task, "cancelled", "При восстановлении обнаружена отмена родительского поручения.");
        continue;
      }
      // An unknown outcome whose attempt never ended is a run we were still watching before this restart.
      const unfinished = task.state === "unknown_outcome" && task.attempts.at(-1) && !task.attempts.at(-1)!.endedAt;
      const interruptedCaller = task.callerExecution && task.state === "paused" && !task.attempts.at(-1)?.endedAt;
      if (task.state === "running" || unfinished || interruptedCaller) {
        const attempt = task.attempts.at(-1);
        if (attempt?.pid && await this.alive(attempt.pid, attempt.pidImage)) {
          this.watching.add(task.id);
          this.deps.locks.confirm(task.id);
          await this.setState(task, "unknown_outcome", `SnarkRoute перезапущен во время выполнения; процесс ${attempt.pid} ещё работает. Жду его завершения, повторного запуска не будет.`, "restart");
        } else {
          if (!task.cancelRequestedAt && task.executor === "jabberwock" && typeof task.executorState?.jabberwock?.routeId === "string") {
            if (attempt) { attempt.endedAt ??= this.iso(); attempt.outcome = "unknown"; }
            this.deps.locks.releaseOwner(task.id);
            task.nextAttemptAt = undefined;
            await this.setState(task, task.pauseRequestedAt ? "paused" : "queued", "Продолжу сохранённый маршрут Jabberwock после восстановления резерва. Прерванные записи проверяет прежний журнал маршрута; новый маршрут не создаётся.", "restart");
          } else await this.evaluateInterrupted(task, task.callerExecution
            ? "SnarkRoute перезапущен, интерактивный допуск утрачен"
            : "SnarkRoute перезапущен во время выполнения, процесс исполнителя уже завершён", { startup: true });
        }
      } else if (task.pauseRequestedAt && !TERMINAL_STATES.has(task.state)) {
        // For an accepted Foreman task the flag pauses monitoring only. Never reopen its work.
        await this.setState(task, "paused", "Пауза восстановлена после перезапуска.");
      } else if (task.state === "awaiting_verification") {
        task.reviewPending = true;
        // Preserve bounded waits for a reviewer. A restart is not a new provider signal.
        const retry = Date.parse(task.nextAttemptAt ?? "");
        if (!task.reviews?.at(-1)?.executorWaitCount || !(retry > this.now() && retry <= this.now() + REVIEW_RECHECK_MAX_MS)) {
          task.nextAttemptAt = undefined;
        }
      } else if (task.state === "unknown_outcome" || task.state === "blocked") {
        this.deps.locks.confirm(task.id);
      } else if (TERMINAL_STATES.has(task.state) || WAITING_STATES.has(task.state)) {
        this.deps.locks.releaseOwner(task.id);
      }
      if (task.leaseId && task.state !== "unknown_outcome" && !this.pausedWithSuspectLock(task)) {
        this.deps.dispatcher.release(task.leaseId); task.leaseId = undefined;
      }
    }
    await this.reconcilePausedWorkspaceLocks();
    for (const lease of this.deps.dispatcher.list()) {
      const task = this.tasks.get(lease.holder);
      if (task && task.state !== "unknown_outcome" && !this.pausedWithSuspectLock(task)
        && !task.reviewRuns?.some(run => !run.endedAt && run.leaseId === lease.id)) this.deps.dispatcher.release(lease.id, { measured: false });
    }
  }

  hasUnconfirmedLeaseHolder(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    return Boolean(task && this.pausedWithSuspectLock(task));
  }

  private pausedWithSuspectLock(task: AgentTask): boolean {
    return task.state === "paused" && this.deps.locks.heldBy(task.id).some(lock => lock.state === "suspect");
  }

  private held = false;
  /** «Применить изменения» is about to replace this process: running steps finish, nothing new starts. Not saved — a new process starts free. */
  holdStarts(on: boolean): void { if (this.held === on) return; this.held = on; if (!on) this.kick(); }
  /** Work that a restart would cut: a running executor, a review, a watched process or an external action in flight. */
  workingTasks(): Array<{ id: string; title: string }> {
    return [...this.tasks.values()].filter(task => this.running.has(task.id) || this.watching.has(task.id) || this.verifying.has(task.id) || !TERMINAL_STATES.has(task.state) && task.effects?.some(effect => effect.state === "started"))
      .map(task => ({ id: task.id, title: task.title }));
  }

  /** What each lock protects, who waits for it and how it can be lifted. Read-only. */
  lockReport(): LockReport[] {
    const waiting = [...this.tasks.values()].filter(task => WAITING_STATES.has(task.state) || activeDispatch(task)?.state === "scheduled");
    return this.deps.locks.list().map(lock => {
      const owner = this.tasks.get(lock.ownerTaskId), holds = owner ? this.executorState(owner) : "unknown";
      return { ...lock, owner: owner ? { title: owner.title, state: owner.state } : undefined, executor: holds,
        waiting: waiting.filter(task => task.id !== lock.ownerTaskId && lockKeysNeeded(task).some(key => lockKeysOverlap(key, lock.key))).map(task => ({ id: task.id, title: task.title })),
        recovery: lock.state !== "suspect" ? "Снимется сама, когда поручение закончит работу."
          : !owner ? "Запись поручения не найдена, поэтому сама не снимется. Проверь, что его процесса нет."
          : owner.state === "paused" ? "Проверяется раз в минуту. Если поручение больше не нужно, закрой его: блокировка снимется вместе с ним."
          : "Снимется после сверки поручения: открой его и выбери исход." };
    });
  }

  /** The owner's «Проверить сейчас»: the same check as the clock's, never a forced release. */
  async recheckLocks(identity: AgentIdentity): Promise<LockReport[]> {
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Проверить блокировки может владелец.", {}, 403);
    this.nextSuspectWorkspaceCheck = 0;
    await this.reconcilePausedWorkspaceLocks();
    return this.lockReport();
  }

  /** Existence of the executor, apart from its last sign of life (attempt.lastSignal) and the task's confirmed progress. */
  executorState(task: AgentTask): "working" | "detached" | "ended" | "none" | "unknown" {
    if (this.running.has(task.id)) return "working";
    if (this.watching.has(task.id)) return "detached";
    const attempt = task.attempts.at(-1);
    return !attempt ? "none" : attempt.endedAt ? "ended" : "unknown";
  }

  private async reconcilePausedWorkspaceLocks(): Promise<void> {
    if (this.closed || this.now() < this.nextSuspectWorkspaceCheck) return;
    this.nextSuspectWorkspaceCheck = this.now() + SUSPECT_WORKSPACE_RECHECK_MS;
    for (const lock of this.deps.locks.list()) {
      if (lock.state !== "suspect") continue;
      const task = this.tasks.get(lock.ownerTaskId);
      if (!task) {
        this.deps.locks.recordSuspectCheck(lock, "Поручение-владелец не найдено. Нужна сверка записи поручения и возможного процесса.");
        continue;
      }
      if (task.state !== "paused") continue;
      const attempt = task.attempts.at(-1);
      const reason = this.pausedLockRetentionReason(task, lock, attempt);
      if (reason) { this.deps.locks.recordSuspectCheck(lock, reason); continue; }
      if (!this.deps.locks.releaseSuspect(lock)) continue;
      task.lockKeys = task.lockKeys.filter(key => key !== lock.key && key !== workspaceLockKey(task.workdir!));
      await this.persist(task, "suspect_workspace_lock_released",
        "Блокировка папки снята после сверки завершённой попытки, браузерного билета, резерва и журнала действий. Поручение осталось на паузе.",
        { key: lock.key, fencing: lock.fencing, attempt: attempt!.n });
    }
  }

  private pausedLockRetentionReason(task: AgentTask, lock: LockRecord, attempt: Attempt | undefined): string | undefined {
    if (!task.workdir || lock.key !== normalizeLockKey(workspaceLockKey(task.workdir)) || lock.ownerAgentId !== task.agentId) {
      return "Блокировка не совпадает с папкой и владельцем попытки. Нужна сверка соответствующей операции.";
    }
    const endedAt = Date.parse(attempt?.endedAt ?? "");
    const acquiredAt = Date.parse(lock.acquiredAt);
    if (!attempt?.outcome || attempt.outcome === "unknown" || !Number.isFinite(endedAt) || !Number.isFinite(acquiredAt) || acquiredAt > endedAt) {
      return "Завершение попытки для этого захвата не подтверждено. Проверьте журнал поручения.";
    }
    if (this.running.has(task.id) || this.watching.has(task.id) || this.verifying.has(task.id) || activeDispatch(task)
      || task.reviewRuns?.some(run => !run.endedAt) || this.deps.dispatcher.list().some(lease => lease.holder === task.id || lease.id === task.leaseId)) {
      return "У поручения осталась активная отправка, проверка или резерв. Дождитесь завершения операции.";
    }
    if (task.effects?.some(effect => effect.state === "started" || effect.state === "unknown")) {
      return "Исход внешнего действия ещё требует сверки. Сначала проверьте журнал действий.";
    }
    // A root PID can disappear before its subprocesses. Only these ticket-scoped
    // browser tasks prove an ended attempt cannot continue writing via the gateway.
    if (attempt.pid || !isChatgptBrowserTask(task)) {
      return "Нужно подтвердить остановку всех процессов исполнителя. Статус одного PID недостаточен для освобождения папки.";
    }
    return undefined;
  }

  private async checkWatched(id: string): Promise<void> {
    const task = this.tasks.get(id);
    const attempt = task?.attempts.at(-1);
    if (!task || !attempt) { this.watching.delete(id); return; }
    if (await this.alive(attempt.pid, attempt.pidImage)) {
      if (task.leaseId) this.deps.dispatcher.heartbeat(task.leaseId);
      return;
    }
    this.watching.delete(id);
    if (task.leaseId) { this.deps.dispatcher.release(task.leaseId, { measured: false }); task.leaseId = undefined; }
    await this.evaluateInterrupted(task, "Процесс исполнителя завершился без связи с SnarkRoute");
  }

  /** The outcome of a run whose output we lost: decided by files and checks, never by a blind rerun. */
  private async evaluateInterrupted(task: AgentTask, reason: string, options: { startup?: boolean } = {}): Promise<void> {
    const attempt = task.attempts.at(-1);
    if (attempt) {
      attempt.endedAt ??= this.iso();
      attempt.outcome = "unknown";
      attempt.changedFiles = changedPaths(attempt.baseline, await this.snapshot(task.workdir));
    }
    if (task.cancelRequestedAt) { await this.finish(task, "cancelled", "Отмена восстановлена после потери связи."); return; }
    if (task.pauseRequestedAt) { task.reviewPending = true; await this.setState(task, "paused", "Пауза восстановлена после потери связи."); return; }
    task.reviewPending = true;
    // Even if nothing changed on disk, an external result may exist. Read it before any retry.
    await this.setState(task, "awaiting_verification", `${reason}; исход передан независимому Приёмщику. Повтор возможен только после проверки результата и журнала действий.`, "restart");
    // 27.12.2026: the start waited here for the checks and the judge of an interrupted task. For more than four minutes
    // the dispatcher answered nobody and the Workshop asked the owner to log in. The first pass of the queue verifies it.
    if (options.startup) { task.nextAttemptAt = undefined; await this.deps.store.saveTask(task); return; }
    await this.runVerification(task).catch(error => this.recoverVerificationError(task, error));
  }

  // ---------------------------------------------------------------- state helpers

  private async wait(task: AgentTask, state: TaskState, reason: string): Promise<void> {
    if (task.state === state && task.reason === reason) return;
    // The journal states what is waited for, so the report need not guess it from the words later.
    await this.setState(task, state, reason, "waiting", state === "waiting_executor" ? { waitKind: waitsForQuota(reason) ? "quota" : "executor" } : undefined);
    await this.recordWaiting(task);
  }

  /** Grows with every change of a task state: a screen that polls one small answer learns that the larger ones are old. */
  stateChanges = 0;

  private async setState(task: AgentTask, state: TaskState, reason: string, eventType = "state", data?: Record<string, unknown>): Promise<void> {
    if (!task.waiting) task.waiting={since:this.iso(),minutes:0,resourceMinutes:0,pausedMinutes:0};
    const elapsed=Math.max(0,(this.now()-Date.parse(task.waiting.since))/60000);
    if (WAITING_STATES.has(task.state)||task.waiting.reason) task.waiting.minutes+=elapsed;
    if (task.state==="waiting_resources"||task.waiting.reason==="resource") task.waiting.resourceMinutes+=elapsed;
    if (task.state==="paused") task.waiting.pausedMinutes+=elapsed;
    task.waiting.since=this.iso();
    task.waiting.reason=data?.waitingFor as "resource"|"executor"|undefined;
    if (state !== "blocked") task.ownerReason = undefined;
    if (task.state !== state) this.stateChanges += 1; // a new wording of the same wait is not news
    task.state = state;
    task.reason = reason;
    if (state !== "waiting_resources") this.deps.dispatcher.clearOwnerTurn(task.id);
    // Waiting is a technical journal event, never an owner question.
    task.ownerWaitNotifiedAt = undefined;
    await this.persist(task, eventType, reason, { state, ...(data ?? {}) });
    await this.notice(task);
  }

  /**
   * D-03: the ONLY way into "blocked". A task may wait for the owner solely for money, the owner's
   * own decision, an external barrier or information nobody can obtain. Everything technical is
   * handled by changing approach, waiting for a resource or finishing with a diagnosis.
   */
  private async block(task: AgentTask, ownerReason: OwnerReason, reason: string, eventType = "blocked"): Promise<void> {
    if (!OWNER_REASONS.includes(ownerReason)) throw new AgentOpsError("BAD_OWNER_REASON", `Недопустимая причина обращения к владельцу: ${ownerReason}`);
    const question = `${OWNER_REASON_LABEL[ownerReason]}. ${reason}`;
    const repeated = task.state === "blocked" && task.ownerReason === ownerReason && task.reason === question && task.ownerQuestionAt;
    if (!repeated) task.ownerQuestionAt = this.iso();
    task.ownerReason = ownerReason;
    await this.setState(task, "blocked", question, eventType, { ownerReason });
    // A question to the owner must reach him (Secretary letter, Telegram), not only sit in the Acceptor's list.
    if (repeated) return;
    try { this.deps.onOwnerQuestion?.(task); } catch { /* notification is best-effort; the task stays blocked and listed */ }
  }

  /** Attempts of the current approach only: the limit is per approach, not per goal (D-03). */
  private attemptsOnStrategy(task: AgentTask): number {
    const from = task.strategyStartAttempt ?? 0;
    // 12.11.2026: four Codex attempts that each ran out of the step allowance (and got it extended) were counted
    // as a spent approach; the working executor was excluded and the task parked on Claude's reserve.
    return task.attempts.filter(attempt => !attempt.resourceWait && !attempt.budgetContinued && attempt.n > from).length;
  }

  /** Runs allowed on one approach (simple-policy.ts, 30.11.2026): the first run and one return, plus any attempt
   * the owner added through reviseBudget. */
  private attemptCap(task: AgentTask): number {
    return attemptLimit(task.spec, (task.budgetHistory ?? []).filter(entry => entry.nextMaxAttempts !== undefined).length);
  }

  /** Opens the next approach; false when every allowed approach is spent. */
  private async rotateStrategy(task: AgentTask, why: string): Promise<boolean> {
    const rotations = task.strategyRotations ?? 0;
    if (rotations + 1 >= strategyLimit(task.spec, DEFAULT_MAX_STRATEGIES)) return false;
    // T05/T06 point 5: measured-quality evidence for the escalation the ladder is about to run (reporting only).
    const escalation = task.executor ? escalationAdvice(summarizeExecutorPerformance([...this.tasks.values()]), inferTaskKind(task.spec), task.executor, this.rank(task)) : undefined;
    task.strategyRotations = rotations + 1;
    task.strategy = `approach-${rotations + 2}`;
    task.strategyStartAttempt = task.attempts.at(-1)?.n ?? 0;
    // D-17: each new approach is the next rung of the escalation ladder.
    const rung = ladderRung(task.strategyRotations);
    task.ladder = { rung, at: this.iso() };
    if (rung === "council" || rung === "top") {
      // The advice changes the way, so executors closed only for "the same way again" may take the task once more.
      for (const [id, reason] of Object.entries(task.excludedExecutors)) if (/^Способ исчерпан|^Повтор/.test(reason)) delete task.excludedExecutors[id];
      if (rung === "top") task.modelTier = "top";
      const advice = await this.deps.council?.advise(task, why, rung).catch(() => undefined);
      if (advice) task.ladder.advice = advice;
    } else if (task.executor && this.hasUsableAlternativeExecutor(task, task.executor)) {
      task.excludedExecutors[task.executor] = "Способ исчерпан; следующий способ — у другого исполнителя";
      task.spec.executor = "auto";
    }
    await this.event(task, "ladder_rung", `Ступень ${LADDER.indexOf(rung) + 1} из ${LADDER.length}: ${RUNG_LABEL[rung]}.`, { rung, advisers: task.ladder.advice?.members.map(member => ({ model: member.model, tier: member.tier, ok: member.ok, ...(member.reason ? { reason: member.reason } : {}), ...(member.usd !== undefined ? { usd: member.usd } : {}) })), ...(escalation ? { measuredEscalation: escalation } : {}) });
    const advised = task.ladder.advice?.text ? `\n${task.ladder.advice.text}` : "";
    const measured = escalation?.strongerExecutorId ? `\nИзмеренное обоснование: ${escalation.reason}; следующий способ предпочтительно у ${escalation.strongerExecutorId}.` : "";
    const nextStep = `Новый способ (${task.strategy}, ступень «${RUNG_LABEL[rung]}»): ${why}. Не повторять прежние действия: по журналу попыток выяснить причину неудачи и выбрать другой путь, инструмент или исполнителя.${advised}${measured}`;
    await this.saveReview(task, makeReview(task, task.reviews?.at(-1)?.criteria ?? [], "change_approach", why, nextStep, this.iso()));
    return true;
  }

  /** Every approach spent: an honest technical failure with a diagnosis request, never a question to the owner. */
  private async giveUp(task: AgentTask, why: string): Promise<void> {
    task.reviewPending = false;
    const approaches = (task.strategyRotations ?? 0) + 1;
    await this.event(task, "diagnosis_needed", `Исчерпаны все способы (${approaches}): ${why}`, { approaches, attempts: task.attempts.length });
    await this.finish(task, "failed", `Исчерпаны все способы (${approaches}) без принятого результата: ${why}. Нужна диагностика причины, а не решение владельца.`);
  }

  /** No usable executor right now: wait and look at the catalog again later; logins and quotas come back. */
  /**
   * 28.11.2026 (zombies): a waiting task nobody can receive the result of is cancelled by the system itself — its goal
   * is closed, or its parent ended unaccepted more than a day ago (a failed parent may still be resumed within that day).
   */
  private async reapOrphans(): Promise<void> {
    for (const task of [...this.tasks.values()]) {
      if (!WAITING_STATES.has(task.state) || this.running.has(task.id) || this.verifying.has(task.id) || task.cancelRequestedAt) continue;
      const parent = task.chain.parentTaskId ? this.tasks.get(task.chain.parentTaskId) : undefined;
      const parentGone = parent && (parent.state === "failed" || parent.state === "cancelled")
        && this.now() - Date.parse(parent.finishedAt ?? parent.updatedAt) >= ORPHAN_GRACE_MS;
      const goalClosed = task.spec.goalId ? this.goals?.closedState?.(task.spec.goalId) : undefined;
      const why = goalClosed ? `цель ${task.spec.goalId} закрыта (${goalClosed})`
        : parentGone ? `родительская задача ${parent!.id} завершилась без принятого результата (${parent!.state})` : undefined;
      if (why) await this.cancelAsSystem(task.id, "orphan reaper", `Отменена системой: ${why}`).catch(error => this.event(task, "reap_failed", String(error)));
    }
  }

  private async waitForExecutor(task: AgentTask, reason: string): Promise<void> {
    task.nextAttemptAt = new Date(this.now() + EXECUTOR_RECHECK_MS).toISOString();
    await this.wait(task, "waiting_executor", `${reason} Перепроверка каталога через ${Math.round(EXECUTOR_RECHECK_MS / 60000)} мин.`);
    await this.deps.store.saveTask(task);
  }

  private async finish(task: AgentTask, state: TaskState, reason: string, eventType = "finished"): Promise<void> {
    task.finishedAt = this.iso();
    this.deps.locks.releaseOwner(task.id);
    task.lockKeys = [];
    if (task.leaseId) { this.deps.dispatcher.release(task.leaseId); task.leaseId = undefined; }
    await this.setState(task, state, reason, eventType);
  }

  /**
   * D-36: the judge has confirmed everything that can be confirmed without the running Workshop, so the result is accepted
   * and moved; the live remainder is told to the owner. Called by auto-integration.ts only, no route leads here.
   */
  async acceptLiveLeft(id: string): Promise<AgentTask> {
    const task = this.require(id), obstacle = task.proof?.obstacle;
    if (task.state !== "paused" || task.pauseRequestedAt || obstacle?.code !== "needs_live" || this.watching.has(id) || this.verifying.has(id)) throw new AgentOpsError("BAD_STATE", "Эту задачу система сама не принимает.");
    task.proof!.obstacle = undefined; task.reviewPending = false;
    await this.finish(task, "verified", `Принято системой. ${obstacle.text.replace("Остальное видно только вживую:", "Остальное посмотри, когда удобно:")}`, "auto_accepted");
    return task;
  }

  async holdAutoMove(id: string, reason: string): Promise<void> {
    const task = this.require(id);
    task.autoHold = { attempt: task.attempts.at(-1)?.n ?? 0, reason };
    await this.persist(task, "auto_move_held", reason);
    await this.notice(task);
  }

  /** The only writer of the integration state besides the store itself. */
  async recordIntegration(task: AgentTask, state: import("./types").IntegrationState, message: string): Promise<void> {
    task.integration = state;
    await this.persist(task, "integration", message, { state: state.state, running: state.running });
    await this.notice(task);
  }

  private async notice(task: AgentTask): Promise<void> {
    const notice = taskNotice(task);
    if (!notice || notice.key === task.noticeKey) return;
    task.noticeKey = notice.key;
    await this.deps.store.saveTask(task);
    try { this.deps.onNotice?.(task, notice); } catch { /* the task itself already shows the same state */ }
  }

  /** The owner's own work only; services keep running forever. */
  private async watchQueue(): Promise<void> {
    const mine = [...this.tasks.values()].filter(task => (task.spec.dispatch === "manual" || task.agentId === "owner") && !task.chain.parentTaskId && !task.scheduleJobId);
    const moving = mine.filter(task => taskView(task).automatic);
    for (const task of moving) if (!task.inQueueRun) { task.inQueueRun = true; await this.deps.store.saveTask(task); }
    const seen = mine.filter(task => task.inQueueRun);
    if (moving.length || !seen.length) return;
    const counted = seen.filter(task => task.state !== "cancelled");
    // One task has its own message; a summary is useful for several. Sent before the marks go: the letter is deduplicated.
    if (counted.length > 1) try { this.deps.onQueueFinished?.({ done: counted.filter(task => task.state === "verified").map(task => task.title), waiting: counted.filter(task => task.state !== "verified").map(task => task.title) }); } catch { /* best effort */ }
    for (const task of seen) { task.inQueueRun = undefined; await this.deps.store.saveTask(task); }
  }

  private async event(task: AgentTask, type: string, message: string, data?: Record<string, unknown>): Promise<void> {
    await this.deps.store.appendEvent(task.id, { at: this.iso(), type, message, ...(data ? { data } : {}) }).catch(() => undefined);
  }

  private async persist(task: AgentTask, type: string, message: string, data?: Record<string, unknown>): Promise<void> {
    task.updatedAt = this.iso();
    await this.deps.store.saveTask(task);
    await this.event(task, type, message, data);
  }
}

export function normalizeSpec(input: TaskSpec): TaskSpec {
  try { validateHandoffSpec(input ?? {}); } catch (error) { if (error instanceof HandoffSpecError) throw new AgentOpsError("BAD_SPEC", error.message, {}, 400); throw error; }
  if (!input || typeof input.goal !== "string" || !input.goal.trim()) throw new AgentOpsError("BAD_SPEC", "Нужна цель поручения (goal).", {}, 400);
  if (input.runWhen !== undefined && input.runWhen !== "computer_free") throw new AgentOpsError("BAD_SPEC", "runWhen поддерживает только computer_free.", {}, 400);
  if (input.deadline !== undefined && !Number.isFinite(Date.parse(input.deadline))) throw new AgentOpsError("BAD_SPEC", "deadline должен быть датой ISO.", {}, 400);
  if (input.goal.length > 40_000) throw new AgentOpsError("BAD_SPEC", "Цель слишком длинная (больше 40 000 символов).", {}, 400);
  if (input.criteria && (!Array.isArray(input.criteria) || !input.criteria.length || input.criteria.length > 30)) throw new AgentOpsError("BAD_SPEC", "Нужны 1–30 критериев.", {}, 400);
  if (input.checks && (!Array.isArray(input.checks) || input.checks.length > 30)) throw new AgentOpsError("BAD_SPEC", "Слишком много проверок (максимум 30).", {}, 400);
  const checks = structuredClone(input.checks ?? []);
  for (const check of checks) {
    if (check.type === "foreman" && !validForemanProbe(check.probe)) throw new AgentOpsError("BAD_SPEC", "Foreman поддерживает file/grep/nogrep/doc/fresh; команды и HTTP задаются штатными проверками.", {}, 400);
    if (check.type === "command" && (!check.command?.trim() || /[\r\n]/.test(check.command))) throw new AgentOpsError("BAD_SPEC", "Команда проверки должна быть одной программой без переводов строк.", {}, 400);
    if (!["foreman", "command", "file_exists", "file_contains", "file_content", "image", "http", "browser_read", "process", "tool", "tool_used", "tool_observations", "acceptor_cycle", "tool_scope", "task_verified", "goldfish_review", "result_format"].includes(check.type)) throw new AgentOpsError("BAD_SPEC", "Неизвестный тип проверки.", {}, 400);
    if (check.type === "result_format" && (!Array.isArray(check.extensions) || !check.extensions.length || check.extensions.length > 10 || check.extensions.some(item => !/^[a-z0-9]{1,8}$/.test(item)))) throw new AgentOpsError("BAD_SPEC", "result_format: 1–10 расширений без точки.", {}, 400);
    if (check.type === "goldfish_review") { const problem = goldfishCheckProblem(check); if (problem) throw new AgentOpsError("BAD_SPEC", problem, {}, 400); }
    if (check.type === "http") {
      const url = new URL(check.url); if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new AgentOpsError("BAD_SPEC", "HTTP проверка требует URL без учётных данных.", {}, 400);
      if (check.absentText !== undefined && (typeof check.absentText !== "string" || !check.absentText || check.absentText.length > 1000)) throw new AgentOpsError("BAD_SPEC", "absentText должен быть непустой строкой до 1000 символов.", {}, 400);
      if (check.pattern !== undefined) { if (typeof check.pattern !== "string" || !check.pattern || check.pattern.length > 300) throw new AgentOpsError("BAD_SPEC", "pattern должен быть регулярным выражением до 300 символов.", {}, 400); if (/\([^)]*[+*}][^)]*\)\s*[+*{]/.test(check.pattern)) throw new AgentOpsError("BAD_SPEC", "pattern с вложенными квантификаторами запрещён: он может подвесить проверку.", {}, 400); try { new RegExp(check.pattern, "g"); } catch { throw new AgentOpsError("BAD_SPEC", "pattern не является регулярным выражением.", {}, 400); } }
      const bound = (value: unknown) => value === undefined || Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1000;
      if (check.matches && (!check.pattern || !bound(check.matches.min) || !bound(check.matches.max))) throw new AgentOpsError("BAD_SPEC", "matches требует pattern и целые пределы 0–1000.", {}, 400);
    }
  }
  for (const check of [...checks, ...(input.effects ?? []).map(effect => effect.check)]) {
    if (check?.type === "browser_read" && (!/^https:\/\//i.test(check.url) || typeof check.text !== "string" || !check.text.trim() || check.text.length > 2000 || check.selector && check.selector.length > 500)) {
      throw new AgentOpsError("BAD_SPEC", "Проверка browser_read требует HTTPS и наблюдаемый текст.", {}, 400);
    }
  }
  const ids = new Set<string>();
  for (const criterion of input.criteria ?? []) {
    if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(criterion.id) || ids.has(criterion.id) || !criterion.description?.trim() || !["machine", "model", "unverifiable"].includes(criterion.review)) throw new AgentOpsError("BAD_SPEC", "Критерий требует уникальный id, описание и способ проверки.", {}, 400);
    ids.add(criterion.id);
    if (criterion.checkIndexes?.some(i => !Number.isInteger(i) || i < 0 || i >= checks.length) || new Set(criterion.checkIndexes).size !== criterion.checkIndexes?.length && criterion.checkIndexes !== undefined) throw new AgentOpsError("BAD_SPEC", "Критерий ссылается на отсутствующую или повторную проверку.", {}, 400);
    if (criterion.review === "machine" && !criterion.checkIndexes?.length) throw new AgentOpsError("BAD_SPEC", "Машинный критерий требует проверку; иначе укажите unverifiable.", {}, 400);
  }
  const positive = (value: number | undefined, min: number, max: number) => value === undefined || Number.isFinite(value) && value >= min && value <= max;
  if (input.foreman && (typeof input.foreman !== "object" || Array.isArray(input.foreman) || !positive(input.foreman.regressionIntervalMs, 10000, 86400000) || input.foreman.sources && (!Array.isArray(input.foreman.sources) || input.foreman.sources.length > 20 || input.foreman.sources.some(p => typeof p !== "string" || !p || p.length > 1000 || /(^|[\\/])\.\.([\\/]|$)|[:*?]/.test(p) || /^[\\/]/.test(p))))) throw new AgentOpsError("BAD_SPEC", "Foreman: интервал 10 секунд–сутки и до 20 относительных файлов источников.", {}, 400);
  if (!positive(input.retry?.maxAttempts, 1, 100) || !positive(input.retry?.sameFailureLimit, 1, 20) || !positive(input.retry?.maxStrategies, 1, 10) || !positive(input.retry?.delayMs, 10, 3600000) || !positive(input.retry?.maxDelayMs, 10, 3600000)
    || !positive(input.budget?.wallMinutes, 1, 600) || !positive(input.budget?.activeMinutes, 1, 600) || !positive(input.budget?.subscriptionRuns, 0, 24) || !positive(input.budget?.maxTurns, 1, 200) || !positive(input.review?.maxRuns, 1, 100) || !positive(input.review?.timeoutMs, 1000, 900000)) throw new AgentOpsError("BAD_SPEC", "Некорректный бюджет или настройка повторов.", {}, 400);
  if (input.budget?.providerCost !== undefined && input.budget.providerCost !== 0) throw new AgentOpsError("BAD_SPEC", "Приёмщик не разрешает платные API; providerCost должен быть 0.", {}, 400);
  if (Object.values(input.resourceLimits ?? {}).some(value => !positive(value, 0, 1000000))) throw new AgentOpsError("BAD_SPEC", "Некорректные ограничения ресурсов.", {}, 400);
  if (input.effects && (input.effects.length > 30 || new Set(input.effects.map(e => e.key)).size !== input.effects.length || input.effects.some(e => !/^[a-zA-Z0-9_.-]{1,80}$/.test(e.key) || !e.description?.trim() || !e.check))) throw new AgentOpsError("BAD_SPEC", "Некорректный журнал внешних действий.", {}, 400);
  if (input.goalId !== undefined && (typeof input.goalId !== "string" || !/^g-\d{8}-[0-9a-f]{8}$/.test(input.goalId))) throw new AgentOpsError("BAD_SPEC", "goalId должен быть идентификатором цели (g-ГГГГММДД-xxxxxxxx).", {}, 400);
  if (input.after !== undefined && (!Array.isArray(input.after) || input.after.length > 20 || input.after.some(id => typeof id !== "string" || !/^t-\d{8}-[0-9a-f]{8}$/.test(id)))) throw new AgentOpsError("BAD_SPEC", "after: до 20 идентификаторов задач.", {}, 400);
  return {
    ...structuredClone(input),
    foreman: input.foreman ?? (checks.some(c => c.type === "foreman") ? {} : undefined),
    goal: input.goal.trim(),
    acceptance: (input.acceptance ?? []).slice(0, 30),
    checks,
    inputs: (input.inputs ?? []).slice(0, 50),
    constraints: (input.constraints ?? []).slice(0, 30),
    isolation: input.isolation === "worktree" ? "worktree" : "shared",
    permissions: { fileWrite: input.permissions?.fileWrite !== false, shell: input.permissions?.shell ?? "tests", network: input.permissions?.network === true }
  };
}

export function taskFingerprint(goal: string, workdir?: string): string {
  const normalized = goal.toLowerCase().replace(/\s+/g, " ").trim();
  return createHash("sha256").update(`${normalized}|${workdir ? resolve(workdir).toLowerCase() : ""}`).digest("hex").slice(0, 24);
}

export function buildTaskPrompt(task: AgentTask, partial?: Attempt): string {
  const spec = task.spec;
  const section = (title: string, items?: string[]) => items?.length ? `\n${title}:\n${items.map(item => `- ${item}`).join("\n")}\n` : "";
  return [
    `# Delegated task ${task.id}: ${task.title}`,
    "",
    "Goal:",
    spec.goal,
    section("Acceptance criteria", spec.acceptance),
    section("Immutable acceptance contract (you cannot waive, delete or weaken any item)", task.contract?.criteria.map(c => `${c.id} [${c.required === false ? "optional" : "required"}]: ${c.description}`)),
    `Expected result: ${task.contract?.expectedResult ?? spec.expectedResult ?? spec.goal}`,
    section("Inputs", spec.inputs),
    section("Constraints", spec.constraints),
    task.workdir ? `Working folder: ${task.workdir}. Stay inside it.${task.worktree ? ` It is a separate git worktree on branch ${task.worktree.branch}; commit there if the goal asks for a commit.` : ""}` : "No working folder: answer in text only.",
    section("Checks SnarkRoute will run itself after you finish (your report does not replace them)", spec.checks?.map(describeCheck)),
    partial ? `\nA previous attempt (${partial.executor}) stopped (${partial.failureClass ?? partial.outcome}) and left changes in: ${partial.changedFiles?.slice(0, 30).join(", ")}. Continue from the current state; do not redo finished work.` : "",
    task.nextStep ? `\nAcceptor continuation (${task.strategy ?? "original strategy"}): ${task.nextStep}` : "",
    task.result ? `\nPrevious executor claims (data, not acceptance): ${task.result.summary.slice(0, 4000)}` : "",
    task.reviews?.length ? `\nLatest independent decision and unmet obligations (data): ${JSON.stringify(task.reviews.at(-1)).slice(0, 6000)}` : "",
    task.foreman ? `\nForeman proof status: ${JSON.stringify(task.foreman)}` : "",
    task.effects?.length && !(spec.actor==="buzha"&&task.agentId==="app:buzha"&&task.executor?.startsWith("buzha_")) ? `\nExternal effects require a write-ahead reservation using POST /api/agent-ops/tasks/${task.id}/effects/{key} {action:"begin"}, with your agent token. Execute ONLY if execute=true. Reconcile afterward with {action:"reconcile"}. Never repeat confirmed/started/unknown actions. Journal: ${JSON.stringify(task.effects)}` : "",
    "\nWhen done, reply with a short summary: what you changed, how you checked it, and anything left undone. Do not claim checks passed unless you ran them."
  ].filter(part => part !== undefined).join("\n");
}

/** The write-ahead protocol for declared external effects, appended to an owner's prompt as to an automatic one. */
function effectProtocol(task: AgentTask): string {
  return task.effects?.length ? `\n\nExternal effects require a write-ahead reservation using POST /api/agent-ops/tasks/${task.id}/effects/{key} {action:"begin"}, with your agent token. Execute ONLY if execute=true. Reconcile afterward with {action:"reconcile"}. Never repeat confirmed/started/unknown actions. Journal: ${JSON.stringify(task.effects)}` : "";
}

export function describeCheck(check: NonNullable<TaskSpec["checks"]>[number]): string {
  if (check.type === "foreman") return `Foreman 2.4 independent probe: ${check.probe}`;
  if(check.type==="task_verified")return `independently accepted direct child in this chain: ${check.taskId}`;
  if (check.type === "command") return `run \`${[check.command, ...(check.args ?? [])].join(" ")}\` (exit code 0)`;
  if (check.type === "file_exists") return `file exists: ${check.path}`;
  if (check.type === "file_contains") return `file ${check.path} contains "${check.text.slice(0, 80)}"`;
  if (check.type === "image") return `read scoped image for independent visual review: ${check.path}`;
  if (check.type === "file_content") return `read file content for independent review: ${check.path}`;
  if (check.type === "http") return `read ${check.url}: HTTP ${check.status ?? 200}${check.json ? `; ${check.json.path} = ${JSON.stringify(check.json.equals)}` : ""}${check.text ? `; contains ${check.text}` : ""}${check.absentText ? `; does not contain ${check.absentText}` : ""}${check.pattern ? `; /${check.pattern}/ ${check.matches?.distinct ? "distinct " : ""}matches ${check.matches?.min ?? 1}..${check.matches?.max ?? "∞"}` : ""}`;
  if (check.type === "change") return `read the change of ${check.path}${check.parts > 1 ? ` (${check.part}/${check.parts})` : ""}`;
  if (check.type === "change_list") return "read the list of changed files";
  if (check.type === "report") return "read the saved result";
  if (check.type === "service_state") return `read the actual state: ${check.service}`;
  if (check.type === "live") return `observe live: ${check.probe}`;
  if (check.type === "shown") return `show the judge ${check.path}${check.line ? `:${check.line}` : ""}${(check.parts ?? 1) > 1 ? ` (${check.part}/${check.parts})` : ""}`;
  if (check.type === "named_code") return "read the code at the places the report names";
  if (check.type === "tool") return `independent tool ${check.tool}: ${check.json ? `${check.json.path} = ${JSON.stringify(check.json.equals)}` : ""}${check.text ? ` contains ${check.text}` : ""}`;
  if (check.type === "result_format") return `среди изменённых файлов есть настоящий ${check.extensions.map(item => "." + item).join(" или ")}`;
  if (check.type === "tool_used") return `actual model tool call and response recorded: ${check.tool}`;
  if (check.type === "browser_read") return `SnarkBrowser independently reads ${check.url}`;
  if (check.type === "tool_observations") return "independently repeat permitted read tools and observe their current results";
  if (check.type === "acceptor_cycle") return "server-recorded rejection followed by actual automatic continuation";
  if (check.type === "tool_scope") return `actual tools stayed within ${check.allowed.join(", ")}`;
  if (check.type === "goldfish_review") return `independent Goldfish ${check.mode ?? "design"} review of ${check.target}: two consecutive clean rounds by history-free reviewers`;
  return `process alive: ${check.pid} ${check.image ?? ""}`;
}

/**
 * Network permission without a declared effect journal normally means "the outcome outside is unknown". When every
 * attempt's executor proved it never acted outside the workspace, there is nothing to recover: fail or continue
 * normally instead of parking the task as unknown_outcome, where neither side could ever close it.
 */
function provenNoExternalEffects(task: AgentTask): boolean {
  return task.attempts.length > 0 && task.attempts.every(attempt => attempt.externalEffects === "none");
}

function failureLabel(failure: FailureClass): string {
  return ({ quota_exhausted: "лимит подписки исчерпан", rate_limited: "временное ограничение частоты", auth: "ошибка авторизации", network: "сеть или сервис недоступны",
    process: "сбой процесса", timeout: "превышено время", model_unavailable: "модель недоступна", cancelled: "отменено", verification: "проверка не прошла", budget: "исчерпан бюджет задачи" } as Record<FailureClass, string>)[failure];
}

/**
 * A reserved tool action that provably did not happen. 21–24.11.2026: two Buzha steps reserved browser_navigate, the
 * server recorded that call as failed, and the attempt ended on its own (out of model turns) — yet the tasks parked in
 * unknown_outcome, and one held Buzha's Chrome Profile 13 for three days. The server records every tool call when it
 * returns; an attempt that ended normally (not killed by a timeout or a cancel) has no call in flight, so no successful
 * call with this effect's key means the action was not performed.
 */
export function notExecuted(task: AgentTask, effect: EffectRecord): boolean {
  const check = effect.check;
  if (check.type !== "tool_used" || !check.effectKey) return false;
  const attempt = task.attempts.find(item => item.n === effect.attempt);
  if (!attempt?.endedAt || attempt.outcome === "unknown" || ["timeout", "cancelled"].includes(attempt.failureClass ?? "")) return false;
  return !(attempt.toolCalls ?? []).some(call => call.ok && call.effectKey === check.effectKey);
}

/** Failures that say nothing about the executor's ability: limits, access and cancels do not escalate (D-23). */
const NOT_ABILITY: readonly string[] = ["quota_exhausted", "rate_limited", "auth", "model_unavailable", "cancelled"];
/**
 * D-23: an attempt by an executor below "high" ended and the task is routed again — so it was not accepted. The next
 * attempt goes to a strong executor instead of trying the weak ones over and over (the ladder's own rung change waits
 * for four attempts of one approach).
 */
export function weakerAttemptRefused(task: AgentTask, adapters: readonly ExecutorAdapter[]): boolean {
  return refusedWeakExecutors(task, adapters).length > 0;
}

/** D-25: the weak executors whose attempts of this task ended unaccepted; none of them is offered the task again. */
export function refusedWeakExecutors(task: AgentTask, adapters: readonly ExecutorAdapter[]): string[] {
  const quality = new Map(adapters.map(adapter => [adapter.id, adapter.profile.quality]));
  return [...new Set(task.attempts.filter(attempt => attempt.endedAt && quality.has(attempt.executor) && quality.get(attempt.executor) !== "high"
    && !NOT_ABILITY.includes(attempt.failureClass ?? "")).map(attempt => attempt.executor))];
}
