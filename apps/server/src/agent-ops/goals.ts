import { randomUUID } from "node:crypto";
import { actorOf, AgentOpsError, type AgentTaskService } from "./tasks";
import type { AgentOpsStore } from "./store";
import { OWNER_REASONS, TERMINAL_STATES, type AgentIdentity, type AgentTask, type OwnerReason } from "./types";

/**
 * D1: the goal layer. A goal is what the owner (or an agent on his behalf) wants achieved; tasks of
 * the shared queue are its stages and carry `spec.goalId`, stages wait for each other with
 * `spec.after`. Progress is counted only by stages the independent Acceptor has accepted.
 */
export type GoalSource = "workshop" | "chatgpt" | "telegram" | "agent" | "mcp";
export type GoalState = "active" | "done" | "cancelled";
export type Goal = {
  id: string;
  title: string;
  description?: string;
  source: GoalSource;
  createdBy: string;
  /** The agent that drives the goal (plans and submits its stages); defaults to the creator. */
  assignee: string;
  state: GoalState;
  priority: number;
  deadline?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  note?: string;
  /** The goal waits for the owner (D-03 reasons only). Without this a decision asked in a chat never reaches him. */
  ownerQuestion?: { revision?: string; reason: OwnerReason; text: string; at: string; by: string };
  /** The owner's last answers, newest first; the driving agent reads them here and in its mailbox. */
  ownerAnswers?: Array<{ decisionId?: string; question: string; answer: string; at: string }>;
  /**
   * The criterion split into observable conditions with their last measured state. Progress of a goal is what is
   * true in the world, not how many queue stages were accepted: on 12.11.2026 the FL.ru profile already had its
   * avatar and cover while the Tasks tab said «не начата».
   */
  measures?: GoalMeasure[];
  /**
   * The owner held the goal: the driver starts no stage and the Secretary does not count it as stalled. 24.11.2026:
   * three repair goals failed step after step (1 of 16, 1 of 11, 0 of 6 accepted) and burned the week's Codex quota
   * in two days; the owner: «Да, приостанови».
   */
  paused?: { at: string; by: string; note?: string };
  /** An agent's goal the owner chose to keep as his own (30.11.2026: goal 15, «Оставить и цель, и Фабрику»):
   * it counts as the owner's work — smart models and the «Моё» column. */
  ownerAdopted?: { at: string; note?: string };
};
export type GoalMeasure = { id: string; label: string; done: boolean; value?: string; checkedAt: string; source: string; by: string };
export type GoalProgress = {
  total: number; verified: number; failed: number; cancelled: number; active: number; needsOwner: number;
  /** Accepted stages out of the stages that still count (cancelled ones do not). */
  percent: number;
  status: "no_stages" | "in_progress" | "needs_owner" | "all_accepted" | "stalled";
};
export type GoalView = Goal & { progress: GoalProgress; stages: Array<{ id: string; title: string; state: AgentTask["state"]; reason: string; after: string[]; agentId: string; updatedAt: string }> };

const SOURCES: GoalSource[] = ["workshop", "chatgpt", "telegram", "agent", "mcp"];

/** The owner's goal: he set it himself in the Workshop, Telegram or ChatGPT, not an agent or an MCP client.
 * The same rule as the Tasks page's «Моё» column (apps/launcher/src/tasksModel.ts, goalBucket). */
export function isOwnerGoal(goal: Pick<Goal, "source" | "createdBy" | "ownerAdopted">): boolean {
  return Boolean(goal.ownerAdopted) || ["workshop", "telegram", "chatgpt"].includes(goal.source) && !goal.createdBy.startsWith("mcp:");
}
const MAX_GOALS = 2000;

export function goalProgress(stages: AgentTask[]): GoalProgress {
  const count = (test: (task: AgentTask) => boolean) => stages.filter(test).length;
  const verified = count(task => task.state === "verified"), failed = count(task => task.state === "failed"), cancelled = count(task => task.state === "cancelled");
  const needsOwner = count(task => task.state === "blocked" && Boolean(task.ownerReason)), active = count(task => !TERMINAL_STATES.has(task.state));
  const counted = stages.length - cancelled;
  const status: GoalProgress["status"] = !stages.length ? "no_stages" : needsOwner ? "needs_owner" : active ? "in_progress" : counted && verified === counted ? "all_accepted" : "stalled";
  return { total: stages.length, verified, failed, cancelled, active, needsOwner, percent: counted ? Math.round(verified / counted * 100) : 0, status };
}

export class GoalService {
  private goals = new Map<string, Goal>();

  constructor(private readonly deps: { store: AgentOpsStore; tasks: AgentTaskService; now?: () => number;
    /** Delivery of a goal question to the owner and of his answer to the driving agent (Secretary letter, Telegram). */
    onOwnerQuestion?: (goal: Goal) => void; onOwnerAnswer?: (goal: Goal, answer: string) => void;
    /** D-24: an act done under the owner's power of attorney (journal of the grant). */
    onGrantUse?: (grantId: string, action: string, target: string) => void }) {}

  private iso(): string { return new Date(this.deps.now?.() ?? Date.now()).toISOString(); }

  async init(): Promise<void> {
    const saved = await this.deps.store.readState<{ goals?: Goal[] }>("goals", {});
    for (const goal of saved.goals ?? []) this.goals.set(goal.id, goal);
    // Stages refer to goals; the task service asks here before accepting a stage.
    this.deps.tasks.attachGoals({ assertCanAttach: (goalId, identity) => this.assertCanAttach(goalId, identity), closedState: goalId => { const goal = this.goals.get(goalId); return goal && goal.state !== "active" ? goal.state : undefined; },
      ownerGoal: goalId => { const goal = this.goals.get(goalId); return Boolean(goal && isOwnerGoal(goal)); } });
  }

  private save(): Promise<void> { return this.deps.store.writeState("goals", { goals: [...this.goals.values()] }); }

  /** The owner, the goal's creator and assignee, and trusted agents (level 3+) see goals: one shared picture. */
  canRead(goal: Goal, identity: AgentIdentity): boolean {
    return identity.kind === "owner" || identity.policy.level >= 3 || goal.createdBy === identity.id || goal.assignee === identity.id;
  }

  /** Board rows may refer to goals outside the first page of goal cards. */
  stateFor(id: string, identity: AgentIdentity): GoalState | undefined {
    const goal = this.goals.get(id);
    return goal && this.canRead(goal, identity) ? goal.state : undefined;
  }

  private canDrive(goal: Goal, identity: AgentIdentity): boolean {
    return identity.kind === "owner" || goal.createdBy === identity.id || goal.assignee === identity.id;
  }

  /** Driving rights, or the owner's power of attorney over other agents' goals (D-24), journaled under the grant. */
  private canManage(goal: Goal, identity: AgentIdentity, action: string): boolean {
    if (this.canDrive(goal, identity)) return true;
    if (!identity.grant?.scopes.includes("goals.manage_any")) return false;
    this.deps.onGrantUse?.(identity.grant.id, action, goal.id);
    return true;
  }

  require(id: string, identity: AgentIdentity): Goal {
    const goal = this.goals.get(id);
    if (!goal) throw new AgentOpsError("GOAL_NOT_FOUND", `Цель ${id} не найдена.`, {}, 404);
    if (!this.canRead(goal, identity)) throw new AgentOpsError("NOT_YOUR_GOAL", `Цель ${id} не видна агенту ${identity.id}.`, {}, 403);
    return goal;
  }

  /** A stage may join an active goal; level 3 agents may add stages to any goal they see, others only to their own. */
  assertCanAttach(goalId: string, identity: AgentIdentity): void {
    const goal = this.require(goalId, identity);
    if (goal.state !== "active") throw new AgentOpsError("GOAL_CLOSED", `Цель ${goalId} уже ${goal.state === "done" ? "достигнута" : "отменена"}.`);
    if (!this.canDrive(goal, identity) && identity.policy.level < 3 && !identity.taskId) throw new AgentOpsError("NOT_YOUR_GOAL", `Добавлять этапы к цели ${goalId} может её автор или исполнитель.`, {}, 403);
  }

  async create(identity: AgentIdentity, input: { title?: unknown; description?: unknown; source?: unknown; assignee?: unknown; priority?: unknown; deadline?: unknown }): Promise<Goal> {
    if (identity.kind === "anonymous") throw new AgentOpsError("IDENTITY_REQUIRED", "Цели ставит владелец или агент с токеном.", {}, 401);
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title || title.length > 200) throw new AgentOpsError("BAD_GOAL", "Нужна формулировка цели до 200 символов.", {}, 400);
    const description = typeof input.description === "string" ? input.description.trim().slice(0, 20_000) : undefined;
    const source = SOURCES.includes(input.source as GoalSource) ? input.source as GoalSource : identity.kind === "owner" ? "workshop" : "agent";
    const deadline = typeof input.deadline === "string" && input.deadline ? input.deadline : undefined;
    if (deadline && !Number.isFinite(Date.parse(deadline))) throw new AgentOpsError("BAD_GOAL", "deadline должен быть датой ISO.", {}, 400);
    const assignee = typeof input.assignee === "string" && /^[a-z]+:[\w.-]{1,80}$/i.test(input.assignee) ? input.assignee : identity.id;
    if (assignee !== identity.id && identity.kind !== "owner" && identity.policy.level < 3) throw new AgentOpsError("BAD_GOAL", "Назначить цель другому агенту может владелец или доверенный агент.", {}, 403);
    const active = [...this.goals.values()].filter(goal => goal.state === "active");
    const duplicate = active.find(goal => goal.title.toLowerCase() === title.toLowerCase());
    if (duplicate) return duplicate;
    if (this.goals.size >= MAX_GOALS) this.prune();
    const at = this.iso();
    const priority = Math.max(0, Math.min(identity.policy.maxPriority, Number.isFinite(Number(input.priority)) ? Number(input.priority) : 50));
    const goal: Goal = { id: `g-${at.slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8)}`, title, ...(description ? { description } : {}), source, createdBy: identity.id, assignee,
      state: "active", priority, ...(deadline ? { deadline } : {}), createdAt: at, updatedAt: at };
    this.goals.set(goal.id, goal);
    await this.save();
    return goal;
  }

  stages(goalId: string): AgentTask[] {
    return this.deps.tasks.list({ limit: 100_000 }).filter(task => task.spec.goalId === goalId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  view(goal: Goal): GoalView {
    const stages = this.stages(goal.id);
    const progress = goalProgress(stages);
    if (goal.measures?.length) {
      // Measured conditions decide the percentage; stages stay visible as the work log.
      const done = goal.measures.filter(measure => measure.done).length;
      progress.percent = Math.round(done / goal.measures.length * 100);
      if (progress.status === "no_stages" || progress.status === "stalled") progress.status = done === goal.measures.length ? "all_accepted" : done ? "in_progress" : progress.status;
    }
    if (goal.state === "active" && goal.ownerQuestion) progress.status = "needs_owner";
    return { ...goal, progress, stages:stages.map(task => ({ id: task.id, title: task.title, state: task.state, reason: task.reason, after: task.spec.after ?? [], agentId: task.agentId, updatedAt: task.updatedAt })) };
  }

  // Filter the complete store first, without computing progress for unrelated goals.
  activeCount(identity: AgentIdentity): number {
    return [...this.goals.values()].filter(g => g.state === "active" && this.canRead(g, identity)).length;
  }

  openQuestions(identity: AgentIdentity): Goal[] {
    return [...this.goals.values()].filter(g => g.state === "active" && g.ownerQuestion && this.canRead(g, identity));
  }

  list(identity: AgentIdentity, filter: { states?: GoalState[]; limit?: number } = {}): GoalView[] {
    return [...this.goals.values()]
      .filter(goal => this.canRead(goal, identity) && (!filter.states || filter.states.includes(goal.state)))
      .sort((a, b) => Number(b.state === "active") - Number(a.state === "active") || b.priority - a.priority || b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.min(500, filter.limit ?? 100))
      .map(goal => this.view(goal));
  }

  /**
   * The driving agent needs the owner for this goal. Only the four D-03 reasons are accepted; the question
   * is shown on the goal («нужен ты») and delivered through the Secretary. Asking again replaces the question.
   */
  async ask(id: string, identity: AgentIdentity, input: { reason?: unknown; text?: unknown }): Promise<GoalView> {
    const goal = this.require(id, identity);
    if (!this.canDrive(goal, identity) && identity.policy.level < 3) throw new AgentOpsError("NOT_YOUR_GOAL", "Спросить владельца по цели может её автор, исполнитель или доверенный агент.", {}, 403);
    if (goal.state !== "active") throw new AgentOpsError("GOAL_CLOSED", `Цель ${id} уже закрыта.`);
    if (!OWNER_REASONS.includes(input.reason as OwnerReason)) throw new AgentOpsError("BAD_OWNER_REASON", `Причина обращения к владельцу: ${OWNER_REASONS.join(", ")}.`, {}, 400);
    const text = typeof input.text === "string" ? input.text.trim().slice(0, 2000) : "";
    if (!text) throw new AgentOpsError("BAD_GOAL", "Нужен вопрос: что решить и какие есть варианты.", {}, 400);
    const at = this.iso();
    const same = goal.ownerQuestion?.text === text && goal.ownerQuestion.by === identity.id && goal.ownerQuestion.reason === input.reason;
    Object.assign(goal, { ownerQuestion: { revision: same ? goal.ownerQuestion?.revision : randomUUID(), reason: input.reason as OwnerReason, text, at: same ? goal.ownerQuestion!.at : at, by: identity.id }, updatedAt: at });
    await this.save();
    if (!same) try { this.deps.onOwnerQuestion?.(goal); } catch { /* delivery is best-effort; the question stays on the goal */ }
    return this.view(goal);
  }

  /**
   * Record what was actually observed for each condition of the criterion. Every entry names its source (a URL,
   * a command, a task id): a measure without a source is an opinion. Conditions not mentioned keep their last value.
   */
  async measure(id: string, identity: AgentIdentity, input: unknown): Promise<GoalView> {
    const goal = this.require(id, identity);
    if (!this.canDrive(goal, identity) && identity.policy.level < 3) throw new AgentOpsError("NOT_YOUR_GOAL", "Отмечать состояние цели может её автор, исполнитель или доверенный агент.", {}, 403);
    if (goal.state !== "active") throw new AgentOpsError("GOAL_CLOSED", `Цель ${id} уже закрыта.`);
    const items = Array.isArray(input) ? input : [];
    if (!items.length || items.length > 20) throw new AgentOpsError("BAD_GOAL", "Нужен список от 1 до 20 условий.", {}, 400);
    const at = this.iso(), current = new Map((goal.measures ?? []).map(measure => [measure.id, measure]));
    for (const raw of items) {
      const item = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const key = typeof item.id === "string" ? item.id.trim() : "";
      const label = typeof item.label === "string" ? item.label.trim().slice(0, 200) : current.get(key)?.label ?? "";
      const source = typeof item.source === "string" ? item.source.trim().slice(0, 500) : "";
      if (!/^[\w.-]{1,40}$/.test(key) || !label || typeof item.done !== "boolean" || !source) throw new AgentOpsError("BAD_GOAL", "Каждое условие: id, label, done (true/false) и source — откуда это известно.", {}, 400);
      current.set(key, { id: key, label, done: item.done, ...(typeof item.value === "string" && item.value.trim() ? { value: item.value.trim().slice(0, 200) } : {}), checkedAt: at, source, by: identity.id });
    }
    if (current.size > 20) throw new AgentOpsError("BAD_GOAL", "У цели не больше 20 условий.", {}, 400);
    Object.assign(goal, { measures: [...current.values()], updatedAt: at });
    await this.save();
    return this.view(goal);
  }

  /** The owner's answer clears the question, stays on the goal and goes to the driving agent. */
  async answer(id: string, identity: AgentIdentity, answer: unknown, decisionId?: string): Promise<GoalView> {
    const goal = this.require(id, identity);
    if (identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "На вопрос по цели отвечает владелец.", {}, 403);
    const text = typeof answer === "string" ? answer.trim().slice(0, 4000) : "";
    if (!goal.ownerQuestion || !text) throw new AgentOpsError("BAD_GOAL", goal.ownerQuestion ? "Нужен текст ответа." : "У цели нет открытого вопроса.", {}, 400);
    const at = this.iso();
    const question = goal.ownerQuestion, previous = goal.ownerAnswers, updated = goal.updatedAt;
    goal.ownerAnswers = [{ question: goal.ownerQuestion.text, answer: text, at, ...(decisionId ? { decisionId } : {}) }, ...(goal.ownerAnswers ?? [])].slice(0, 10);
    const attempted = goal.ownerAnswers;
    delete goal.ownerQuestion;
    goal.updatedAt = at;
    try { await this.save(); }
    catch (error) {
      // A pending receipt is not proof of delivery. Keep any newer question intact.
      if (goal.ownerAnswers === attempted) goal.ownerAnswers = previous;
      goal.ownerQuestion ??= question;
      if (goal.updatedAt === at) goal.updatedAt = updated;
      throw error;
    }
    try { this.deps.onOwnerAnswer?.(goal, text); } catch { /* the answer is already stored on the goal */ }
    return this.view(goal);
  }

  /** done needs every stage finished (or the owner's word); cancel also cancels unfinished stages. */
  /**
   * Hold or release a goal. Its open stages are not touched: only their submitter or the owner controls a task, so the
   * view lists them and the owner pauses them in the Workshop if they should not run either.
   */
  async hold(id: string, identity: AgentIdentity, paused: boolean, note?: string): Promise<GoalView> {
    const goal = this.require(id, identity);
    if (identity.policy.level < 3 && !this.canManage(goal, identity, paused ? "goal_hold" : "goal_release")) throw new AgentOpsError("NOT_YOUR_GOAL", "Приостановить цель может владелец, её автор, исполнитель или доверенный агент.", {}, 403);
    if (goal.state !== "active") throw new AgentOpsError("GOAL_CLOSED", `Цель ${id} уже закрыта.`);
    const at = this.iso();
    if (paused) goal.paused = { at, by: identity.id, ...(note ? { note: note.slice(0, 500) } : {}) };
    else delete goal.paused;
    goal.updatedAt = at;
    await this.save();
    return this.view(goal);
  }

  async close(id: string, identity: AgentIdentity, state: "done" | "cancelled", note?: string): Promise<GoalView> {
    const goal = this.require(id, identity);
    if (!this.canManage(goal, identity, `goal_close:${state}`)) throw new AgentOpsError("NOT_YOUR_GOAL", "Закрыть цель может владелец, её автор, исполнитель или агент по доверенности владельца.", {}, 403);
    if (goal.state !== "active") return this.view(goal);
    const open = this.stages(id).filter(task => !TERMINAL_STATES.has(task.state));
    if (state === "done" && open.length && identity.kind !== "owner") throw new AgentOpsError("GOAL_HAS_OPEN_STAGES", `У цели ещё ${open.length} незавершённых этапов.`, { open: open.map(task => task.id) });
    // 28.11.2026: stages owned by another agent used to survive here (the refusal was swallowed) and wait for weeks.
    // Whoever may close the goal ends all of its stages; the reason names who closed it.
    if (state === "cancelled") for (const task of open) await this.deps.tasks.cancelAsSystem(task.id, "goal close", `Цель ${id} отменена (${actorOf(identity)})`);
    const at = this.iso();
    Object.assign(goal, { state, updatedAt: at, closedAt: at, ...(note ? { note: note.slice(0, 2000) } : {}) });
    await this.save();
    return this.view(goal);
  }

  /** Keeps the store bounded: the oldest closed goals go first, active ones are never dropped. */
  private prune(): void {
    const closed = [...this.goals.values()].filter(goal => goal.state !== "active").sort((a, b) => (a.closedAt ?? a.updatedAt).localeCompare(b.closedAt ?? b.updatedAt));
    for (const goal of closed.slice(0, Math.max(1, this.goals.size - MAX_GOALS + 1))) this.goals.delete(goal.id);
  }
}
