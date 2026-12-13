import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AgentRegistry } from "../agent-ops/agents";
import type { AgentTaskService } from "../agent-ops/tasks";
import type { AgentIdentity, AgentTask, TaskSpec } from "../agent-ops/types";
import { AgentOpsError, normalizeSpec } from "../agent-ops/tasks";
import { simplePolicy } from "../agent-ops/simple-policy";
import { buzhaHome, buzhaMemory, buzhaWorkspace } from "./memory";
import { BUZHA_TOOLS } from "./tools";
import { BUZHA_EXTERNAL_SCHEDULES, buzhaSchedules, normalizeBuzhaOccurrence } from "./schedules";
import type { BuzhaCommunications } from "./communications";

/** Request keys of server-side jobs that submit through submitTrusted with their own tools and contract. Buzha's
 * memory keeps only the prompt, so an unbound record of such a job must never be "recovered" as an ordinary task:
 * 30.11.2026 the partner mailing came back without its mailbox tools and Codex spent 13 runs on a task that could
 * not send a single letter. The job itself retries on its next run with the full contract. */
export const TRUSTED_JOB_KEYS = [/^partner-outreach:/];

export class BuzhaAgentService {
  private timer?: NodeJS.Timeout;
  private polling?: Promise<void>;
  private lastError = "";
  /** Request keys Buzha's memory holds without a task: shown, never resubmitted on their own (simple policy). */
  unbound: string[] = [];
  private pending = new Map<string, { content: string; run: Promise<any> }>();
  constructor(private readonly deps: { tasks: AgentTaskService; registry: AgentRegistry; memory?: typeof buzhaMemory; workspace?: (id: number) => string;runtimeVersion?:Record<string,unknown>; communications?: BuzhaCommunications;
    /** A step of a goal shows as its stage: the requester must be allowed to add stages to that goal. */
    assertGoal?: (goalId: string, identity: AgentIdentity) => void }) {}
  private memory(path?: string, body?: unknown) { return (this.deps.memory ?? buzhaMemory)(path, body); }
  start() { this.deps.registry.app("buzha", "Бужа"); this.timer = setInterval(() => { if (!this.polling) this.polling = this.poll().catch(e => { this.lastError = String(e); }).finally(() => { this.polling = undefined; }); }, 3000); this.timer.unref?.(); }
  close() { if (this.timer) clearInterval(this.timer); this.deps.communications?.close(); }

  async status(identity?: AgentIdentity) {
    let memory: any;
    try { memory = await this.memory(); this.lastError = ""; } catch (error) { this.lastError = String(error); }
    const canSeeAll = !identity || identity.kind === "owner" || identity.id === "app:buzha";
    const tasks = this.deps.tasks.list({ agentId: "app:buzha", limit: 60 }).filter(task => canSeeAll || task.spec.inputs?.includes(`requested-by:${identity!.id}`));
    const executors = [...this.deps.tasks.probeSnapshot()].filter(([id]) => id.startsWith("buzha_")).map(([id, probe]) => ({ id, ...probe }));
    const lastCall = (task:AgentTask) => task.attempts.flatMap(attempt => attempt.modelCalls ?? []).filter(call => call.ok).at(-1);
    const latestRun = [...tasks].sort((a,b)=>(Date.parse(lastCall(b)?.at??"")||0)-(Date.parse(lastCall(a)?.at??"")||0))[0];
    const current = tasks.find(task => !["verified", "failed", "cancelled", "blocked"].includes(task.state)) ?? latestRun;
    const actual = current ? lastCall(current) : undefined;
    const settings = buzhaSchedules(memory?.agent_schedule);
    const routingReason = current && Object.keys(current.excludedExecutors).length ? `Предыдущий подход недоступен: ${Object.entries(current.excludedExecutors).map(([executor, reason]) => `${executor}: ${reason}`).join("; ")}. ${current.reason}` : current?.reason;
    return { id: "buzha", name: "Бужа", persistentIdentity: true, runtimeVersion:this.deps.runtimeVersion, memory: join(buzhaHome(), "data", "buzha.sqlite3"), identitySource: join(buzhaHome(), "identity.md"),
      connected: Boolean(memory), configuredModel: memory?.model || "auto · локальная подходящая модель, затем разрешённые подписки", actualModel: actual?.model ?? null, actualProvider: actual?.provider ?? null,
      modelObservation:actual&&current?{taskId:current.id,at:actual.at,active:current.state==="running",taskState:current.state}:null,
      configuredModelNote: memory?.model?.startsWith("openrouter:") ? "Исторический выбор OpenRouter сохранён. Постоянный исполнитель сейчас использует подходящие локальные модели и разрешённые подписки; этот API не включён в его роли. Платный API автоматически не используется." : "Маршрутизатор учитывает сложность, доступность и права. Локальная подходящая модель имеет приоритет; фактическая модель показана отдельно.",
      executor: current?.executor ?? null, reason: routingReason ?? (this.lastError || "Ожидает поручение"), executors, tools: BUZHA_TOOLS, browser: { sessionId: "default", profile: "Profile 13", policy: "existing-central-SnarkBridge-work-policy; write-ahead shared effects" },
      limitations: ["Текстовый провайдер управляет структурированным циклом инструментов; native tool calling не объявляется.", "Рабочие профили, загрузки и адресная переписка проходят существующую централизованную политику SnarkBridge. Пароли, безопасность, юридические согласия, идентификация, платежи, удаление аккаунта и CAPTCHA остаются за владельцем.", "Квитанция команды не подтверждает публикацию или отправку: Приёмщик независимо читает фактический результат. При неизвестном исходе действие не повторяется.", "Локальная модель может ожидать GPU/RAM; неизвестная квота не считается свободной, платные API не используются."],
      messages: canSeeAll ? memory?.messages?.slice(-100) ?? [] : [], schedules: settings, communications: this.deps.communications?.status() ?? null, tasks: tasks.map(task => this.view(task, true)), error: this.lastError || null };
  }
  task(id: string, identity: AgentIdentity): AgentTask { const task = this.deps.tasks.get(id); if (!task || task.agentId !== "app:buzha") throw new AgentOpsError("TASK_NOT_FOUND", "Задача Бужи не найдена.", {}, 404); if (identity.kind !== "owner" && identity.id !== "app:buzha" && !task.spec.inputs?.includes(`requested-by:${identity.id}`)) throw new AgentOpsError("NOT_OWNER", "Это поручение другого отправителя.", {}, 403); return task; }
  /** Read-only projection for the original sender, including delegated executors.
   * Authorize against the Buzha ancestor, never against a caller-supplied agent id.
   * Full transcripts/events remain on their existing authenticated endpoints.
   */
  observeTask(id: string, identity: AgentIdentity) {
    const task = this.deps.tasks.get(id);
    if (!task) throw new AgentOpsError("TASK_NOT_FOUND", "Задача не найдена.", {}, 404);
    let anchor = task;
    const visited = new Set<string>();
    while (anchor.agentId !== "app:buzha") {
      if (visited.has(anchor.id) || visited.size >= 64) throw new AgentOpsError("TASK_CHAIN_INVALID", "Цепочка задачи повреждена.", {}, 409);
      visited.add(anchor.id);
      const parent = anchor.chain.parentTaskId && this.deps.tasks.get(anchor.chain.parentTaskId);
      if (!parent || parent.chain.rootTaskId !== task.chain.rootTaskId) throw new AgentOpsError("TASK_NOT_FOUND", "Исходное поручение Бужи не найдено.", {}, 404);
      anchor = parent;
    }
    this.task(anchor.id, identity);
    const compact = (value: AgentTask) => ({
      id:value.id, state:value.state, reason:value.reason?.slice(0,3000), executor:value.executor,
      createdAt:value.createdAt, updatedAt:value.updatedAt, finishedAt:value.finishedAt,
      parentTaskId:value.chain.parentTaskId, nextStep:value.nextStep?.slice(0,3000), nextAttemptAt:value.nextAttemptAt,
      waiting:value.waiting, deadline:value.spec.deadline, taskBudget:this.deps.tasks.budgetUsage(value),
      chainBudget:this.deps.tasks.chainBudget(value.chain.rootTaskId),
      effects:value.effects?.map(effect=>({key:effect.key,state:effect.state})),
      result:{summary:value.result?.summary?.slice(0,4000)},
      reviews:value.reviews?.slice(-1).map(review=>({decision:review.decision,reason:review.reason?.slice(0,2000)})),
      attempts:value.attempts.slice(-1).map(attempt=>({executor:attempt.executor,outcome:attempt.outcome,startedAt:attempt.startedAt,endedAt:attempt.endedAt})),
      links:this.view(value).links
    });
    const children=this.deps.tasks.list({limit:Number.MAX_SAFE_INTEGER}).filter(value=>value.chain.parentTaskId===task.id && value.chain.rootTaskId===task.chain.rootTaskId);
    return {task:compact(task),rootTaskId:anchor.id,children:children.slice(0,100).map(compact),childrenTruncated:children.length>100};
  }
  async conversation(id:string,identity:AgentIdentity){const task=this.task(id,identity),memory=await this.memory(),work=memory.agent_work?.find((w:any)=>w.task_id===id);const messages=(memory.messages??[]).filter((m:any)=>work&&[work.user_message_id,work.assistant_message_id].includes(m.id));const reply=messages.find((m:any)=>m.id===work?.assistant_message_id&&m.role==="assistant");return{taskId:id,persistent:true,messages,observedLinksSaved:this.view(task).links.filter(link=>reply?.content?.includes(link.url))};}
  async acknowledgeScheduleSource(identity:AgentIdentity,input:{sourceClientId:string;proof:string;verifiedBothSides:boolean;noUnfinishedExternalEffects:boolean}) {
    if(identity.kind!=="owner") throw new AgentOpsError("OWNER_ONLY","Владельца источника подтверждает только владелец.",{},403);
    if(!input.verifiedBothSides||!input.noUnfinishedExternalEffects||!input.sourceClientId?.startsWith("mcp:")||typeof input.proof!=="string"||input.proof.trim().length<40) throw new AgentOpsError("SOURCE_PROOF_REQUIRED","Нужно подтверждение обеих сторон, точный MCP client id и проверка незавершённых внешних действий. Без этого источник не активируется.",{},409);
    if(this.deps.tasks.list({agentId:"app:buzha",limit:1000}).some(t=>t.effects?.some(e=>["started","unknown"].includes(e.state)))) throw new AgentOpsError("UNKNOWN_EFFECT","Сначала независимо сверить незавершённые внешние действия Бужи.",{},409);
    const memory=await this.memory(), settings=JSON.parse(memory.agent_schedule??JSON.stringify(BUZHA_EXTERNAL_SCHEDULES));
    if(settings.owner!=="chatgpt"||settings.localEnabled!==false) throw new AgentOpsError("SCHEDULE_OWNER_CONFLICT","Источник должен оставаться ChatGPT без второго локального планировщика.");
    await this.memory("/api/agent/schedules",{...settings,handoff:{verifiedByOwner:true,sourceClientId:input.sourceClientId,proof:input.proof.slice(0,6000),verifiedAt:new Date().toISOString()}});
    return {owner:"chatgpt",localEnabled:false,sourceIntegration:"owner_verified_chatgpt_source"};
  }
  async scheduleTrigger(identity:AgentIdentity,input:{automationId:string;scheduledFor:string;content:string;quality?:"normal"|"high";dryRun?:boolean}) {
    const occurrence=normalizeBuzhaOccurrence(input.automationId,input.scheduledFor), memory=await this.memory();
    const settings=JSON.parse(memory.agent_schedule??JSON.stringify(BUZHA_EXTERNAL_SCHEDULES));
    const verified=settings.owner==="chatgpt"&&settings.localEnabled===false&&settings.handoff?.verifiedByOwner===true;
    if(!verified||input.dryRun) return {...occurrence,accepted:false,prepared:true,sourceVerified:verified,owner:"chatgpt",localEnabled:false,reason:verified?"Предпросмотр: задача не создавалась.":"Интеграция подготовлена, источник ChatGPT ещё не согласован с общей очередью. Требуется подтверждение обеих сторон владельцем; локальный scheduler выключен."};
    if(identity.kind!=="owner"&&identity.id!==settings.handoff.sourceClientId) throw new AgentOpsError("WRONG_SCHEDULE_SOURCE","Это срабатывание разрешено только подтверждённому клиенту источника.",{},403);
    const existing=memory.agent_work?.find((row:any)=>row.request_key===occurrence.requestKey);
    if(!existing && this.deps.tasks.list({agentId:"app:buzha",limit:1000}).some(t=>t.effects?.some(e=>["started","unknown"].includes(e.state)))) throw new AgentOpsError("UNKNOWN_EFFECT","Предыдущее внешнее действие требует сверки. Новый плановый запуск не создаётся.",{},409);
    const result=await this.submit(identity,{content:input.content,quality:input.quality??"normal",requestKey:occurrence.requestKey});
    return {...occurrence,accepted:true,owner:"chatgpt",localEnabled:false,...result};
  }
  view(task: AgentTask, compact = false) {
    const observed=new Set(task.attempts.flatMap(a=>a.toolCalls??[]).filter(call=>call.ok&&call.tool==="browser_observe_url").map(call=>String(call.arguments.url??"")));
    for(const check of task.result?.checks??[])if(check.ok&&check.check.type==="tool"&&check.check.tool==="browser_observe_url"&&check.source==="SnarkBridge/MCP:browser_observe_url"&&check.content){try{const proof=JSON.parse(check.content);if(proof.independentReload===true&&typeof proof.url==="string")observed.add(proof.url);}catch{}}
    const links=[...observed].flatMap(url=>{try{const target=new URL(url);if(target.protocol!=="https:"||target.username||target.password)return[];if(target.hostname==="www.fl.ru"&&target.pathname.startsWith("/users/buzhastudio/"))return[{url,label:"Профиль / работа на FL.ru",verified:task.state==="verified"}];if(target.hostname==="mail.google.com"&&/#(?:sent|all)\//.test(target.hash))return[{url,label:"Подтверждение в рабочей почте",verified:task.state==="verified"}];return[];}catch{return[];}});
    return { ...(compact ? compactTaskView(task) : task),links, taskBudget: this.deps.tasks.budgetUsage(task), chainBudget: this.deps.tasks.chainBudget(task.chain.rootTaskId) };
  }
  private memoryTask(task: AgentTask) { const links=this.view(task).links,base=task.state==="verified"?task.reviews?.at(-1)?.reason??task.result?.summary:task.result?.summary;const summary=links.length?`Независимо наблюдаемые ссылки · ${task.state==="verified"?"задача принята":"приёмка не завершена"}:\n${links.map(link=>link.url).join("\n")}\n${base??""}`:base; return { id: task.id, state: task.state, reason: task.reason.slice(0, 3000), nextStep: task.nextStep?.slice(0, 3000), attempts: task.attempts.slice(-1).map(a => ({ model: a.model, provider: a.provider, executor: a.executor })), result: { summary: summary?.slice(0, 12000) }, reviews: task.reviews?.slice(-1).map(r => ({ decision: r.decision, criteria: r.criteria.map(c => ({ criterionId: c.criterionId, status: c.status })) })), evidence: task.evidence?.slice(-10).map(e => ({ id: e.id })) }; }

  async submit(identity: AgentIdentity, input: { content: string; requestKey: string; quality?: "normal" | "high"; qualityFallback?: "free_cloud"; demo?: boolean; goalId?: string; contract?: Partial<TaskSpec>; existingMessageId?: number }) {
    if (!input.requestKey?.trim() || !input.content?.trim() || input.content.length > 40000) throw new AgentOpsError("BAD_REQUEST", "Нужны поручение и устойчивый requestKey.");
    const key = `${identity.id}:${input.requestKey}`, active = this.pending.get(key); if (active) { if (active.content !== input.content) throw new AgentOpsError("IDEMPOTENCY_CONFLICT", "Один requestKey нельзя использовать для другого поручения."); return active.run; }
    const run = this.submitOnce(identity, input).finally(() => this.pending.delete(key)); this.pending.set(key, { content: input.content, run }); return run;
  }
  /** Server-side jobs only (never HTTP/MCP): a fixed contract with extra scoped tools, e.g. the partner mailing's
   * owner-mailbox tools, which no ordinary Buzha task (inbound mail, other agents) may receive. */
  async submitTrusted(identity: AgentIdentity, input: { content: string; requestKey: string; quality?: "normal" | "high"; qualityFallback?: "free_cloud" }, internal: { tools: string[]; contract: Partial<TaskSpec> }) {
    if (!input.requestKey?.trim() || !input.content?.trim() || input.content.length > 40000) throw new AgentOpsError("BAD_REQUEST", "Нужны поручение и устойчивый requestKey.");
    // A contract the queue would refuse is refused here, before Buzha's memory records the prompt (30.11.2026).
    normalizeSpec({ title: "check", actor: "buzha", goal: input.content, ...internal.contract, tools: internal.tools } as TaskSpec);
    const key = `${identity.id}:${input.requestKey}`, active = this.pending.get(key); if (active) return active.run;
    const run = this.submitOnce(identity, input, internal).finally(() => this.pending.delete(key)); this.pending.set(key, { content: input.content, run }); return run;
  }
  private async submitOnce(identity: AgentIdentity, input: { content: string; requestKey: string; quality?: "normal" | "high"; qualityFallback?: "free_cloud"; demo?: boolean; goalId?: string; contract?: Partial<TaskSpec>; existingMessageId?: number }, internal?: { tools: string[]; contract: Partial<TaskSpec> }) {
    // Never accept another agent's proposed permission expansion as an owner's setting.
    if (input.contract && identity.kind !== "owner") throw new AgentOpsError("OWNER_ONLY", "Произвольный контракт Бужи задаёт только владелец; другим агентам доступен ограниченный рабочий контур.", {}, 403);
    if (input.existingMessageId && identity.kind !== "owner" && identity.id !== "app:buzha") throw new AgentOpsError("NOT_OWNER", "Привязка существующей переписки разрешена только Буже и владельцу.", {}, 403);
    if (input.goalId) { if (!this.deps.assertGoal) throw new AgentOpsError("BAD_REQUEST", "Привязка к цели недоступна."); this.deps.assertGoal(input.goalId, identity); }
    const record = await this.memory("/api/agent/inbox", { ...input, requesterId: identity.id });
    const requester = JSON.parse(record.payload).requesterId;
    if (requester && requester !== identity.id && identity.kind !== "owner" && identity.id !== "app:buzha") throw new AgentOpsError("IDEMPOTENCY_CONFLICT", "Этот requestKey принадлежит другому отправителю.", {}, 403);
    if (record.task_id) { const task = this.deps.tasks.get(record.task_id); if (task) return { task: this.view(task), deduplicated: true }; throw new AgentOpsError("TASK_NOT_FOUND", "Память ссылается на отсутствующую задачу; требуется восстановление, повторное действие не запускается."); }
    const workspace = (this.deps.workspace ?? buzhaWorkspace)(record.user_message_id); await mkdir(workspace, { recursive: true });
    const quality = input.quality === "high" || input.demo ? "high" : "normal";
    const spec: TaskSpec = {
      title: input.content.split(/\r?\n/)[0].slice(0, 100), actor: "buzha", goal: input.content, ...(input.goalId ? { goalId: input.goalId } : {}),
      inputs: [`requested-by:${JSON.parse(record.payload).requesterId ?? identity.id}`],
      expectedResult: "Проверяемый ответ на исходное поручение с фактическими наблюдениями, источниками и явно указанными ограничениями в answer.md.",
      tools: BUZHA_TOOLS, workspace, permissions: { fileWrite: true, shell: "tests", network: false },
      // D-21: with the submitter's consent a strong step may go to buzha_free while every high-quality Buzha role is closed.
      requirements: { kind: "agent_tool", quality, ...(input.qualityFallback === "free_cloud" && !input.demo ? { qualityFallback: "free_cloud" as const } : {}) },
      allowedExecutors: ["buzha_local", "buzha_codex", "buzha_claude", "buzha_free", "codex_cli", "claude_code"], executor: quality === "normal" ? "buzha_local" : "buzha_codex",
      checks: [{ type: "file_content", path: "answer.md" }, { type: "tool_observations" }, { type: "tool_scope", allowed: BUZHA_TOOLS }], criteria: [{ id: "answer", description: input.content, review: "model", checkIndexes: [0, 1, 2] }],
      review: { forceStrong: quality === "high", maxRuns: 8 }, retry: { maxAttempts: 4, sameFailureLimit: 2, delayMs: 2000, maxDelayMs: 30000 }, budget: { wallMinutes: 180, activeMinutes: 30, subscriptionRuns: 6, maxTurns: quality === "high" ? 30 : 8, providerCost: 0 }
    };
    if (input.demo) {
      spec.review = { forceStrong: false, maxRuns: 8 };
      spec.goal += "\nControlled acceptance demonstration only. FIRST work attempt: call bridge_status and browser_sessions (batch the independent reads), then write answer.md containing only `SnarkBridge: ok` and stop with done:true. Intentionally omit Profile 13 and Проверено so the Acceptor detects the gap. On a continuation from the Acceptor, call the same real read tools, process their actual results, and write a complete answer.md containing `SnarkBridge: ok`, `Profile 13`, and `Проверено`. Do not send messages, navigate, modify accounts or contact commercial sites. Batch reads on the first model turn, write answer.md and done:true on the second turn.";
      spec.expectedResult = "Реальный вызов инструментов, подтверждённые SnarkBridge и Chrome Profile 13, полный answer.md после исправления предусмотренного недочёта.";
      spec.checks = [{ type: "tool", tool: "bridge_status", json: { path: "status", equals: "ok" } }, { type: "tool", tool: "browser_sessions", json: { path: "sessions.0.profile_directory", equals: "Profile 13" } },
        { type: "tool_used", tool: "bridge_status" }, { type: "tool_used", tool: "browser_sessions" }, { type: "file_contains", path: "answer.md", text: "SnarkBridge: ok" }, { type: "file_contains", path: "answer.md", text: "Profile 13" }, { type: "file_contains", path: "answer.md", text: "Проверено" },
        { type: "acceptor_cycle" }, { type: "tool_scope", allowed: ["bridge_status", "browser_sessions", "workspace_write"] }];
      spec.criteria = [{ id: "bridge", description: "Приёмщик независимо подтвердил ответ SnarkBridge", review: "machine", checkIndexes: [0] }, { id: "profile", description: "Независимо подтверждён именно Profile 13", review: "machine", checkIndexes: [1] },
        { id: "tool_cycle", description: "Настоящая модель вызвала инструменты и получила ответы", review: "machine", checkIndexes: [2, 3] }, { id: "complete_answer", description: "Полный ответ после продолжения", review: "machine", checkIndexes: [4, 5, 6] },
        { id: "automatic_continuation", description: "Сервер отклонил недочёт и автоматически запустил продолжение", review: "machine", checkIndexes: [7] }, { id: "safe_scope", description: "Не было отправок, навигации и изменений аккаунтов", review: "machine", checkIndexes: [8] }];
    }
    if (input.contract) { const allowed = new Set(["expectedResult", "checks", "criteria", "budget", "review"]); if (Object.keys(input.contract).some(key => !allowed.has(key))) throw new AgentOpsError("BAD_REQUEST", "Настраиваются только критерии, проверки и бюджет; личность, папка и инструменты остаются фиксированными."); Object.assign(spec, input.contract); if (spec.checks?.some(check => check.type === "http")) spec.permissions = { ...spec.permissions, network: true }; }
    if (internal) { Object.assign(spec, internal.contract); spec.tools = internal.tools; }
    spec.idempotencyKey = `buzha:message:${record.user_message_id}`;
    // Preserve the trusted job identity independently of the prompt and the
    // memory idempotency key. Never expose an inbound message key to the board.
    const fromBuzha = identity.id === "app:buzha" && requester === identity.id;
    const scheduleJobId = fromBuzha && internal && input.requestKey.startsWith("partner-outreach:") ? "partner.outreach"
      : fromBuzha && !internal && input.requestKey.startsWith("buzha:inbound:") ? "buzha.communications" : null;
    const { task, deduplicated } = await this.deps.tasks.submit(this.deps.registry.app("buzha", "Бужа"), spec, { scheduleJobId });
    await this.memory("/api/agent/bind", { requestKey: input.requestKey, taskId: task.id });
    await this.memory("/api/agent/update", { task: this.memoryTask(task) }); return { task: this.view(task), deduplicated };
  }
  async control(id: string, identity: AgentIdentity, action: "pause" | "resume" | "cancel" | "continue") {
    const task = this.deps.tasks.get(id); if (!task || task.agentId !== "app:buzha") throw new AgentOpsError("TASK_NOT_FOUND", "Задача Бужи не найдена.", {}, 404);
    if (identity.kind !== "owner" && identity.id !== "app:buzha" && !task.spec.inputs?.includes(`requested-by:${identity.id}`)) throw new AgentOpsError("NOT_OWNER", "Управлять этим поручением может отправитель или владелец.", {}, 403);
    // The public Buzha facade may manage only its own task; it never changes executor rights.
    const owner = identity.kind === "owner" ? identity : this.deps.registry.app("buzha", "Бужа");
    const result = action === "continue" ? await this.deps.tasks.resolve(id, owner, "continue", "Продолжить из интерфейса Бужи") : await this.deps.tasks[action](id, owner);
    await this.memory("/api/agent/update", { task: this.memoryTask(result) }); return this.view(result);
  }
  async pollCommunications(identity: AgentIdentity) {
    if (identity.kind !== "owner" && identity.id !== "app:buzha") throw new AgentOpsError("OWNER_ONLY", "Проверку входящих запускает Бужа или владелец.", {}, 403);
    await this.deps.communications?.poll(true);
    return { communications: this.deps.communications?.status() ?? null };
  }
  private async poll() {
    const memory = await this.memory();
    if (!memory.agent_schedule) await this.memory("/api/agent/schedules", BUZHA_EXTERNAL_SCHEDULES);
    const unbound: string[] = [];
    for (const work of (memory.agent_work ?? []).slice(0, 100)) {
      if (!work.task_id && TRUSTED_JOB_KEYS.some(rx => rx.test(String(work.request_key)))) continue;
      // Simplification step 1 (agent-ops/simple-policy.ts): no rescuer. An unbound record is reported, not
      // resubmitted on its own; whoever sent it sends it again (same requestKey → the same record is bound).
      if (!work.task_id && simplePolicy()) { unbound.push(String(work.request_key)); continue; }
      if (!work.task_id) { const input = JSON.parse(work.payload); await this.submit(this.deps.registry.owner("recover canonical Buzha inbox"), { ...input, requestKey: work.request_key }); }
      else { const task = this.deps.tasks.get(work.task_id); if (task) await this.memory("/api/agent/update", { task: this.memoryTask(task) }); }
    }
    this.unbound = unbound;
    // E1: new inbound mail/Telegram/SMS are polled by the Workshop scheduler (agent-ops/schedules.ts), not by this heartbeat.
  }
}

/**
 * 13.11.2026: buzha_status weighed 16 MB for 12 tasks — every browser snapshot of every tool call (7 MB) and every
 * evidence body (9 MB) went out in full, so agents calling it hit their output limit and the Workshop panel
 * downloaded it on every refresh. The view keeps what the panel shows; full records stay on disk and in buzha_task.
 */
export function compactTaskView(task: AgentTask, limits = { evidence: 20, toolCalls: 30, text: 2000 }): AgentTask {
  const clip = (value: unknown) => { const text = typeof value === "string" ? value : JSON.stringify(value) ?? ""; return text.length > limits.text ? `${text.slice(0, limits.text)}… (${text.length} симв.)` : value; };
  return { ...task,
    attempts: task.attempts.map(attempt => ({ ...attempt, baseline: undefined, toolCalls: attempt.toolCalls?.slice(-limits.toolCalls).map(call => ({ ...call, result: clip(call.result) })) })),
    evidence: task.evidence?.slice(-limits.evidence).map(item => ({ ...item, content: typeof item.content === "string" ? String(clip(item.content)) : item.content, detail: String(clip(item.detail)) })) } as AgentTask;
}
