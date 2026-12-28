/**
 * Shared vocabulary of the agent operations layer: computer modes, resource
 * leases, executor quota, delegated tasks. Persisted under data/agent-ops.
 */

export type ComputerMode = "owner_busy" | "background" | "free";

export const COMPUTER_MODE_LABELS: Record<ComputerMode, string> = {
  owner_busy: "Компьютер нужен мне",
  background: "Можно работать в фоне",
  free: "Компьютер свободен"
};

export type TaskState =
  | "queued"
  | "waiting_window"
  | "waiting_resources"
  | "waiting_executor"
  | "running"
  | "paused"
  | "blocked"
  | "failed"
  | "cancelled"
  | "unknown_outcome"
  | "awaiting_verification"
  | "verified";

export const TASK_STATE_LABELS: Record<TaskState, string> = {
  queued: "в очереди",
  waiting_window: "ждёт рабочего окна",
  waiting_resources: "ждёт ресурсов",
  waiting_executor: "ждёт исполнителя",
  running: "выполняется",
  paused: "приостановлена",
  blocked: "заблокирована",
  failed: "ошибка",
  cancelled: "отменена",
  unknown_outcome: "неизвестный исход",
  awaiting_verification: "исполнитель закончил, ждёт приёмки",
  verified: "принята"
};

export const TERMINAL_STATES = new Set<TaskState>(["failed", "cancelled", "verified"]);
export const WAITING_STATES = new Set<TaskState>(["queued", "waiting_window", "waiting_resources", "waiting_executor"]);

/** Why an executor attempt ended; quota, rate limit, auth, network and process failures are kept apart. */
export type FailureClass =
  | "quota_exhausted"
  | "rate_limited"
  | "auth"
  | "network"
  | "process"
  | "timeout"
  | "model_unavailable"
  | "cancelled"
  | "verification"
  | "budget";

export type TaskCheck =
  | { type: "foreman"; probe: string }
  | { type: "command"; command: string; args?: string[]; timeoutMs?: number; /** Folder inside the workspace. */ cwd?: string; /** Run without the owner's keys. */ isolated?: boolean }
  /** Planned by the Acceptor itself (proof-plan.ts); never accepted from a submitter. */
  | { type: "change"; path: string; part: number; parts: number; base?: string }
  | { type: "change_list"; files: string[]; omitted: string[] }
  | { type: "report"; omitted: string[] }
  /** At least one file the server saw changed has this extension and really is such a file. */
  | { type: "result_format"; extensions: string[] }
  | { type: "service_state"; service: "queue" | "tech_radar" }
  | { type: "live"; probe: import("./live-probes").LiveProbe; files: string[] }
  | { type: "named_code" }
  /** A file the judge asked to see: a part of it, or the place around a line. */
  | { type: "shown"; path: string; line?: number; part?: number; parts?: number }
  | { type: "file_exists"; path: string }
  | { type: "file_contains"; path: string; text: string }
  | { type: "file_content"; path: string }
  | { type: "image"; path:string }
  | { type: "http"; url: string; status?: number; text?: string; absentText?: string; pattern?: string; matches?: { min?: number; max?: number; distinct?: boolean }; json?: { path: string; equals: string | number | boolean | null }; timeoutMs?: number }
  | { type: "browser_read"; url: string; session?: string; selector?: string; text: string }
  | { type: "process"; pid: number; image?: string }
  | { type: "tool"; tool: string; arguments?: Record<string, unknown>; json?: { path: string; equals: string | number | boolean | null }; text?: string }
  | { type: "tool_used"; tool: string; effectKey?: string }
  | { type: "tool_observations" }
  | { type: "acceptor_cycle" }
  | { type: "task_verified"; taskId:string }
  | { type: "tool_scope"; allowed: string[] }
  | GoldfishCheck;
/** Independent Goldfish review of a document (design) or of an implementation against its approved spec (conformance). See goldfish.ts. */
export type GoldfishLens = "requirements" | "design_critic" | "zoom_out" | "comprehension" | "implementation_readiness" | "conformance";
export type GoldfishCheck = { type: "goldfish_review"; mode?: "design" | "conformance"; target: string; context?: string[]; lenses?: GoldfishLens[]; approvedTask?: string; resolution?: string; allowedChanges?: string[]; minFamilies?: number; maxRounds?: number; maxRuns?: number };
// Re-observe the read tools used by an actor, rather than trusting its saved report.
export type AgentToolCall = { id: string; attempt: number; at: string; tool: string; arguments: Record<string, unknown>; ok: boolean; result: unknown; provider?: string; model?: string; effectKey?: string };
/** Cost tier of an executor or a model call: local, subscription quota, free API, paid API (D-17). */
export type ExecutorTier = "local" | "subscription" | "free" | "paid";
export type ModelCall = { id?: string; at: string; provider: string; model: string; tier: ExecutorTier; ok: boolean; runId?: string; sessionId?: string; tokens?: number; costUsd?: number };

export type TaskCriterion = { id: string; description: string; required?: boolean; checkIndexes?: number[]; review: "machine" | "model" | "unverifiable"; unverifiableReason?: string; maxAgeMs?: number };
export type TaskContract = { version: 1; revision: number; originalGoal: string; expectedResult: string; criteria: TaskCriterion[]; amendments: Array<{ at: string; by: string; note: string; previous: TaskSpec }> };
export type CriterionVerdict = { criterionId: string; status: "confirmed" | "missing" | "unverifiable"; evidenceIds: string[]; reason: string; /** D-33: who can still prove it — the executor, or only the installed Workshop. */ needs?: "executor" | "show" | "live" };
export type ImageInput={path:string;sha256:string;mime:"image/png"|"image/jpeg"};
export type TaskEvidence = { id: string; attempt: number; revision: number; criterionId: string; checkIndex: number; source: string; observedAt: string; independent: true; ok: boolean; detail: string; content?: string; /** Same observation as this earlier item: the text is stored once. */ contentOf?: string; truncated?: boolean; digest: string;imageInput?:ImageInput };
export type AcceptorDecision = "accept" | "continue" | "change_approach" | "wait_resource" | "blocked" | "owner_action";
/**
 * D-03: the only reasons a task may wait for the owner. Technical trouble (no executor, exhausted
 * attempts of one approach, partial edits, a failed worktree) is handled by the system itself.
 */
export type OwnerReason = "needs_money" | "owner_decision" | "external_barrier" | "unobtainable_info";
export const OWNER_REASONS: readonly OwnerReason[] = ["needs_money", "owner_decision", "external_barrier", "unobtainable_info"];
export type AcceptanceReview = { id: string; at: string; attempt: number; revision: number; decision: AcceptorDecision; executorWaitCount?: number; reason: string; nextStep: string; criteria: CriterionVerdict[]; failureSignature: string; resultFingerprint: string; strategy: string; reviewer?: { executor: string; model?: string; level: "local" | "strong" }; evidenceIds: string[] };
export type TaskEffect = { key: string; description: string; check: TaskCheck; browser?: import("../services/snarkbrowser/actions").BrowserEffect };
export type EffectRecord = TaskEffect & { state: "pending" | "started" | "unknown" | "confirmed" | "refused"; attempt?: number; startedAt?: string; checkedAt?: string; confirmedAt?: string; detail?: string };
export type ReviewRun = { id: string; executor: string; model?: string; level: "local" | "strong"; startedAt: string; endedAt?: string; outcome?: string; pid?: number; pidImage?: string; error?: string; response?: string; leaseId?: string; usage?: Record<string, number>; cost?: { tier: "local" | "subscription" | "api"; providerCost: 0 };images?:ImageInput[]; purpose?: "goldfish" };

export type TaskKind = "code_edit" | "code_review" | "text" | "analysis" | "agent_tool";

/** D-28: the owner's view of a task — plain Russian, written by whoever prepared it; never invented by the server. */
export type HandoffCard = { title?: string; summary?: string; why?: string; benefit?: string; expectedResult?: string; doneCriteria?: string[]; priority?: "low" | "normal" | "high" | "urgent"; source?: string };
/** One saved version of the self-contained prompt for an advanced executor. */
export type HandoffPromptVersion = { n: number; text: string; at: string; by: string; source: "submitted" | "generated" | "owner_edit" | "continuation" };
export type HandoffDispatchState = "scheduled" | "sending" | "accepted" | "running" | "finished" | "failed" | "refused" | "withdrawn";
/** One attempt of the executor and model the owner chose, never of another one (D-28). `auto` — the queue itself went on with the same choice (D-31). */
export type HandoffDispatch = {
  id: string; requestKey: string; by: string; requestedAt: string;
  executor: string; model: string; effort?: string; promptVersion: number;
  workspace?: string; isolation?: "shared" | "worktree"; permissions?: { shell?: "none" | "tests" | "workspace"; network?: boolean }; timeoutMinutes: number;
  state: HandoffDispatchState; /** D-28 clarification: a saved owner authorization, not a started attempt. */
  deferred?: boolean; auto?: boolean; /** D-28 clarification: since when this saved authorization has been waiting for the same obstacle; a lasting refusal goes to the owner. */ waitingSince?: string;
  /** D-31: why the queue stopped going on by itself after this dispatch. */ stopped?: string; attemptN?: number; pid?: number; sessionId?: string; actualModel?: string;
  acceptedAt?: string; endedAt?: string; reason?: string; changedFiles?: string[];
};
export type HandoffState = { prompts: HandoffPromptVersion[]; dispatches: HandoffDispatch[]; promptCopiedAt?: string };

/** The delegation contract an agent submits. */
export type TaskSpec = {
  /** D-28: "manual" — the task waits in «Готова к передаче» until the owner sends it to an advanced executor; no automatic routing. */
  dispatch?: "manual" | "auto";
  /** D-28: owner card and the prepared prompt (from ChatGPT, agents, Tech Radar or the owner). */
  handoff?: { card?: HandoffCard; prompt?: string; inputDigest?: string };
  /** Opt-in monitoring of this same task. No additional registry or executor. */
  foreman?: { sources?: string[]; regressionIntervalMs?: number };
  title?: string;
  goal: string;
  /** A queued manual dispatch waits for the «Компьютер свободен» mode; «Запустить сейчас» is the owner's word and does not wait. */
  runWhen?: "computer_free";
  expectedResult?: string;
  criteria?: TaskCriterion[];
  effects?: TaskEffect[];
  /** maxAttempts counts attempts of ONE approach (D-03); maxStrategies bounds how many approaches are tried. */
  retry?: { maxAttempts?: number; sameFailureLimit?: number; delayMs?: number; maxDelayMs?: number; maxStrategies?: number };
  review?: { forceStrong?: boolean; timeoutMs?: number; maxRuns?: number; allowUnknownSubscriptionQuota?: boolean };
  resourceLimits?: { vramMiB?: number; ramMiB?: number; cpuSlots?: number };
  actor?: string;
  tools?: string[];
  acceptance?: string[];
  checks?: TaskCheck[];
  inputs?: string[];
  /** Library binding for project handoffs. Always check the registered workspace as well. */
  projectId?: string;
  workspace?: string;
  isolation?: "shared" | "worktree";
  constraints?: string[];
  permissions?: { fileWrite?: boolean; shell?: "none" | "tests" | "workspace"; network?: boolean };
  budget?: { wallMinutes?: number; activeMinutes?: number; subscriptionRuns?: number; maxTurns?: number; providerCost?: number };
  /** Optional wall-clock deadline (ISO). Unlike the active budget (activeMinutes, or wallMinutes when absent), it keeps running while the task waits. */
  deadline?: string;
  priority?: number;
  executor?: string;
  allowedExecutors?: string[];
  /** web: the task needs live web search (cited sources); only executors with web access and permissions.network fit. */
  /** qualityFallback "free_cloud" (D-21): while no executor of the required quality can take the task, a free cloud executor
   *  one rank below may; the strong review still judges the result. */
  requirements?: { kind?: TaskKind; quality?: "basic" | "normal" | "high"; contextTokens?: number; web?: boolean; qualityFallback?: "free_cloud" };
  idempotencyKey?: string;
  parentTaskId?: string;
  /** D1: the goal this task is a stage of; sub-tasks inherit it. */
  goalId?: string;
  /** D1: tasks that must be accepted before this one starts (stage order inside a goal). */
  after?: string[];
  onPartial?: "block" | "continue";
  allowDuplicate?: boolean;
};

export type CheckResult = { check: TaskCheck; ok: boolean; detail: string; durationMs: number; content?: string; truncated?: boolean; observedAt?: string; source?: string;imageInput?:ImageInput; /** The check could not run yet (reviewer quota, GPU): keep the result, do not restart the executor. */ wait?: string };

export type Attempt = {
  n: number;
  executor: string;
  startedAt: string;
  endedAt?: string;
  pid?: number;
  pidImage?: string;
  /** Peaks of the started program with its children, from samples every 15 s; absent when it runs inside another service. */
  load?: { ramMiB: number; vramMiB: number; gpuPercent: number; cpuPercent: number; samples: number };
  outcome?: "succeeded" | "failed" | "cancelled" | "unknown";
  failureClass?: FailureClass;
  error?: string;
  sessionId?: string;
  model?: string;
  baseline?: WorkspaceSnapshot;
  changedFiles?: string[];
  strategy?: string;
  provider?: string;
  modelCalls?: ModelCall[];
  toolCalls?: AgentToolCall[];
  /** The executor's own proof that this attempt could not act outside the workspace (e.g. no shell, no network tool). */
  externalEffects?: "none";
  requestedModel?: string;
  /** D-28: reasoning effort the owner chose for this attempt, the prompt version sent and the dispatch it belongs to. */
  effort?: string;
  promptVersion?: number;
  dispatchId?: string;
  resourceWait?: boolean;
  /** The executor's last sign of life in this attempt and the file edits it reported. Not a confirmed result. */
  lastSignal?: { at: string; text: string; steps: number; edits?: number; editedAt?: string };
  /** Ended on the task's own step allowance, which the quota ledger then extended: a continuation of the same
   * work, not a failed approach (D-14: only the quota ledger stops subscription work). */
  budgetContinued?: boolean;
};

export type WorkspaceSnapshot = { kind: "git" | "files" | "none"; head?: string; entries: Record<string, string>; capturedAt: string; truncated?: boolean };

/** How an accepted result travels from the agent's worktree into the working Workshop (integration.ts). */
export type IntegrationState = { state: "checking" | "conflict" | "blocked" | "failed" | "applied"; at: string; files: string[]; reason?: string; commit?: string; merged?: string; server?: boolean; ui?: boolean; running?: "restart_required" | "confirmed";
  /** D-36: moved by the system, which also restarts the server for it. */ auto?: boolean;
  /** Nothing is wrong with the result itself: main moved on or the check was interrupted. */ retry?: boolean;
  /** The merge commit whose code was taken back after the new server did not start. */ rolledBack?: string };

export type TaskChain = {
  rootTaskId: string;
  parentTaskId?: string;
  depth: number;
  agents: string[];
  fingerprints: string[];
};

export type TaskResult = {
  summary: string;
  executor: string;
  model?: string;
  provider?: string;
  changedFiles: string[];
  checks: CheckResult[];
  workdir?: string;
  branch?: string;
  artifactPath?: string;
  usage?: Record<string, number>;
  cost: { tier: ExecutorTier; providerCost: number; note: string };
};

export type AgentTask = {
  archivedAt?: string;
  /** Set by internal submitters only. Null marks a known non-scheduled request. */
  scheduleJobId?: "buzha.communications" | "partner.outreach" | null;
  /** Server-recorded lifetime of an already-running caller. This is not a dispatch option. */
  callerExecution?: { expiresAt: string };
  /** D-28: prompt versions and owner dispatches to advanced executors. */
  handoff?: HandoffState;
  /** Server-assigned resource priority, not part of the caller-supplied TaskSpec. */
  resourceOrigin?: "owner" | "agent";
  ownerWaitNotifiedAt?: string;
  /** The owner's decision is separate from machine acceptance; tied to the exact review. */
  ownerReviewHistory?: Array<{ reviewId: string; at: string; by: string; decision: "accept" | "rework"; note: string }>;
  foreman?: { status: "current" | "stale" | "regressed" | "unknown"; checkedAt: string; nextCheckAt: string; fingerprint?: string; regressions: number; acceptedReviewId?: string; ownerAcceptance?: { at: string; by: string; quote: string; reviewId: string }; comments?: Array<{ ts: string; by: string; text: string }>; actionKeys?: string[] };
  id: string;
  spec: TaskSpec;
  title: string;
  state: TaskState;
  reason: string;
  agentId: string;
  chain: TaskChain;
  fingerprint: string;
  priority: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  executor?: string;
  executorState?: Record<string, Record<string, unknown>>;
  routing?: { checkedAt: string; preference: "local" | "subscription"; candidates: import("./router").RouteCandidate[]; selected?: string; resourceReason?: string;
    /** Observation only: persisted before dispatch and never used to control it. */
    shadow?: { recommendedExecutor: string; recommendedModel?: string; taskKind: TaskKind; predictedAt: string; actualExecutor?: string; actualModel?: string; reviewId?: string; accepted?: boolean;
      observation?: { attempts: number; durationMs?: number; errors: string[]; usage?: Record<string, number>; providerCost?: number } } };
  excludedExecutors: Record<string, string>;
  attempts: Attempt[];
  workdir?: string;
  worktree?: { path: string; branch: string; repo: string };
  lockKeys: string[];
  leaseId?: string;
  cancelRequestedAt?: string;
  result?: TaskResult;
  contract?: TaskContract;
  integration?: IntegrationState;
  /** D-36: why the system leaves the move of this attempt to the owner. */
  autoHold?: { attempt: number; reason: string };
  /** Belongs to the queue that is being worked off now; kept in the task so a restart does not lose the summary. */
  inQueueRun?: boolean;
  /** Key of the last message to the owner: one episode, one message. */
  noticeKey?: string;
  /** The Acceptor's own plan for criteria that came without checks. */
  proof?: { attempt: number; at: string; from: number; criteria: string[]; labels: string[]; omitted: string[]; packages: string[]; prepAttempts: number; prepared?: string; allowNetwork?: boolean;
    /** The submitter's own criteria that got more to read (long files, files the judge asked for): their original check indexes. */
    extended?: Record<string, number[]>;
    obstacle?: { code: import("./proof-plan").ProofObstacleCode; text: string; action?: "recheck" | "allow_network"; at: string } };
  evidence?: TaskEvidence[];
  reviews?: AcceptanceReview[];
  reviewRuns?: ReviewRun[];
  /** D-34: what the judge asked the Acceptor to show; kept for the next attempts, so nobody asks for it again. */
  asked?: { files: string[]; tests: string[]; missing: string[]; attempt: number; rounds: number };
  /** D-35: what the strong judge has already confirmed about exactly this result (same attempt, same files). */
  confirmedByJudge?: { attempt: number; mark: string; criteria: Record<string, string> };
  /** Reviewer runs are counted from here: the owner pressed «Проверить ещё раз». */
  reviewsFrom?: string;
  effects?: EffectRecord[];
  nextAttemptAt?: string;
  reviewPending?: boolean;
  pauseRequestedAt?: string;
  nextStep?: string;
  strategy?: string;
  /** Approaches opened after the first one, and the attempt number where the current one began. */
  strategyRotations?: number;
  strategyStartAttempt?: number;
  /** D-17: the escalation rung of the current approach and what the council or the top model advised. */
  ladder?: { rung: import("./ladder").LadderRung; at: string; advice?: import("./ladder").CouncilAdvice };
  /** Set on the top rung: executors run their strongest model. */
  modelTier?: "top";
  /** Set only while the task is "blocked": why the owner, and nobody else, is needed. */
  ownerReason?: OwnerReason;
  /** Stable owner-question episode across unrelated budget/status writes. */
  ownerQuestionAt?: string;
  /** Stable source line for an owner question extracted from an accepted answer.md. */
  ownerQuestionSource?: string;
  /** Receipt persisted atomically with requeue: replaying one decision never resumes twice. */
  ownerDecisions?: Array<{ id: string; by: string; at: string; discussionUrl: string; answer: string }>;
  dependsOn?: string[];
  budgetPolicyId?: string;
  /** Subscription runs the owner added himself on top of the automatic ceilings («Продлить»). */
  ownerExtraRuns?: number;
  ownerExtraMinutes?: number;
  budgetHistory?: Array<{ at: string; by: string; reason: string; previous: TaskSpec["budget"]; next: TaskSpec["budget"]; subscriptionRunsUsed: number;previousMaxAttempts?:number;nextMaxAttempts?:number;attemptsUsed?:number }>;
  waiting?: { since: string; minutes: number; resourceMinutes: number; pausedMinutes: number; reason?: "resource"|"executor" };
  /** Goldfish review rounds per goldfish_review check (key: goldfishKey(check)). */
  goldfish?: Record<string, import("./goldfish").GoldfishState>;
};

export type TaskEvent = { at: string; type: string; message: string; data?: Record<string, unknown> };

export type AgentKind = "owner" | "mcp" | "persona" | "app" | "task" | "anonymous";

/**
 * D-02 access levels: 0 observer, 1 worker, 2 autonomous operator, 3 trusted representative,
 * 4 owner. Level 3 holds almost all owner rights; money beyond the envelope, rights and secrets stay at 4.
 */
export type AccessLevel = 0 | 1 | 2 | 3 | 4;
export const ACCESS_LEVEL_NAMES: Record<AccessLevel, string> = { 0: "наблюдатель", 1: "работник", 2: "автономный оператор", 3: "доверенный представитель", 4: "владелец" };

export type AgentPolicy = {
  id: string;
  level: AccessLevel;
  allowedExecutors: string[];
  maxDelegationDepth: number;
  chainBudget: { tasks: number; wallMinutes: number; subscriptionRuns: number };
  workspaceRoots: string[];
  maxPriority: number;
  canSetComputerMode: boolean;
  canUseHeavyGpu: boolean;
  dailyTaskLimit: number;
};

/** `grant` (D-24): scopes the owner granted to this MCP session; the identity stays the agent's own. */
export type AgentIdentity = { id: string; kind: AgentKind; label: string; policy: AgentPolicy; taskId?: string; grant?: { id: string; scopes: Array<"tasks.control_any" | "tasks.resolve_any" | "goals.manage_any"> } };
