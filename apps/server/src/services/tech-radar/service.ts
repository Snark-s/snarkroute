import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "../errors";
import { assertSubscriptionPick, subscriptionModelOptions } from "../subscription-models";
import { geminiFreeTransport } from "../../agent-ops/gemini-free-executor";
import { geminiFreeApiKey } from "../../providers/gemini-free";
import { radarDataRoot, startRadarScheduler } from "../radar";
import { analyseProject, compareCapabilities, meaningfulChanges, preferredRadarProvider, recommend, validateAnalysis, type RadarProvider } from "./analysis";
import { GithubSources, isNetworkError, normalizeGithubUrl } from "./github";
import { capabilityCatalog, workshopInventory } from "./inventory";
import { isGithubRepositoryLink, parseTelegramSource, readTelegramSource, type TelegramKind, type TelegramSource } from "./telegram";
import type { RadarPick } from "./analysis";
import type { RadarChoice } from "./types";
import { RABBIT_BATCH, RABBIT_PENDING_LIMIT, runRabbitTriage, type RabbitFinding, type RabbitMessage, type RabbitTriage } from "./rabbit";
import { matchUpstream, upstreamChanges } from "./upstream";
import { analyseCatalogReview, protectedProject, reviewFingerprint } from "./review";
import type { Analysis, AnalysisResult, Catalog, Decision, InventoryTool, Job, Snapshot } from "./types";

/** Before a model call: which subscription may analyse now, or why the job must wait (quota ledger, owner's automation limits). */
export type RadarGate = (choice?: RadarChoice) => Promise<{ provider?: RadarProvider; wait?: { reason: string; until: number } }>;
type Options = {
  directory?: string; collect?: (url: string, fresh?: boolean) => Promise<Snapshot>;
  analyse?: (snapshot: Snapshot, catalog: Catalog, provider?: RadarProvider, pick?: RadarPick) => Promise<Analysis | AnalysisResult>;
  inventory?: () => Promise<InventoryTool[]>; now?: () => Date; gate?: RadarGate; telegramFetch?: typeof fetch; triage?: RabbitTriage;
};
const ACTIVE_JOB = ["queued", "fetching", "analysing"];
/** A job that keeps hitting a wall (network, quota) waits instead of failing, but not forever. */
export const RADAR_MAX_RETRIES = 6;
/** A waiting job is looked at again at least this often: limits and the owner's reserve change long before a reset date. */
export const RADAR_RECHECK_MS = 30 * 60_000;
const waitEnds = (item: { updatedAt: string; waiting?: { until: string } }) => Math.min(Date.parse(item.waiting!.until), Date.parse(item.updatedAt) + RADAR_RECHECK_MS);
const LINK = /https?:\/\/[^\s<>"'`\])]+/gi;
/** Queue order: a higher priority first, then the arrival order (default 0 keeps the previous first-in-first-out). */
export const byPriority = (a: Job, b: Job) => (b.priority ?? 0) - (a.priority ?? 0) || Date.parse(a.createdAt) - Date.parse(b.createdAt);

/** Errors worth waiting out: network, provider usage/quota limits, GitHub rate limits. Everything else fails the job. */
export function radarRetryDelay(error: unknown, retries: number): { reason: string; delayMs: number } | undefined {
  const message = errorMessage(error);
  if (/лимит|limit|quota|квот|usage|429|rate|исчерпан|too many/i.test(message)) return { reason: `Ждёт квоты или лимита: ${message.slice(0, 300)}`, delayMs: 30 * 60_000 };
  if (isNetworkError(error) || /^Сеть:/.test(message)) return { reason: `Сеть недоступна: ${message.slice(0, 300)}`, delayMs: Math.min(60, 2 ** retries) * 60_000 };
  return undefined;
}
/** One durable serial queue, using the same JSON snapshot/atomic rename pattern as H3Queue. */
export class TechRadarService {
  readonly directory: string;
  private state: Catalog = { schemaVersion: 1, projects: [], jobs: [], inventory: [] };
  private ready?: Promise<void>;
  private writes: Promise<unknown> = Promise.resolve();
  private worker?: Promise<void>;
  private closed = false;
  private readonly lockOwner = randomUUID();
  private ownsLock = false;
  private stopScheduler?: () => void;
  private wakeTimer?: NodeJS.Timeout;
  private readonly gate?: RadarGate;
  private readonly telegramFetch: typeof fetch;
  private telegramPolling?: Promise<unknown>;
  private readonly triage: RabbitTriage;
  private rabbitRunning?: Promise<unknown>;
  private readonly collect: NonNullable<Options["collect"]>;
  private readonly inspectUpstream: GithubSources["inspectUpstream"];
  private readonly analyse: NonNullable<Options["analyse"]>;
  private readonly inventory: NonNullable<Options["inventory"]>;
  private readonly now: () => Date;
  constructor(options: Options = {}) {
    this.directory = options.directory ?? join(radarDataRoot(), "tech-radar");
    const github = new GithubSources({ directory: join(this.directory, "github-cache") });
    this.collect = options.collect ?? ((url, fresh) => github.collect(url, fresh));
    this.inspectUpstream = (url, candidate) => github.inspectUpstream(url, candidate);
    this.analyse = options.analyse ?? ((snapshot, catalog, provider, pick) => analyseProject(snapshot, catalog, undefined, provider, pick));
    this.gate = options.gate;
    this.telegramFetch = options.telegramFetch ?? fetch;
    this.triage = options.triage ?? runRabbitTriage;
    this.inventory = options.inventory ?? workshopInventory;
    this.now = options.now ?? (() => new Date());
  }

  init(): Promise<void> {
    return this.ready ??= this.load().catch(async error => { await this.releaseLock(); throw error; });
  }
  get isClosed() { return this.closed; }
  private async load() {
    await mkdir(this.directory, { recursive: true });
    await this.acquireLock();
    try {
      const state = JSON.parse(await readFile(join(this.directory, "catalog.json"), "utf8")) as Catalog;
      if (state.schemaVersion !== 1 || !Array.isArray(state.projects) || !Array.isArray(state.jobs) || !Array.isArray(state.inventory)) throw new Error("Invalid schema");
      for (const project of state.projects) {
        if (!Array.isArray(project.research) || !Array.isArray(project.decisions) || !project.watch || normalizeGithubUrl(project.canonicalUrl).sourceKey !== project.sourceKey) throw new Error("Invalid project");
      }
      if (state.jobs.some(job => !state.projects.some(p => p.id === job.projectId) || !["queued", "fetching", "analysing", "failed", "completed"].includes(job.status))) throw new Error("Invalid queue");
      this.state = state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Каталог Технорадара повреждён или имеет неизвестную версию. Файлы сохранены; восстановите catalog.backup.json вручную.");
    }
    const inventory = await this.inventory();
    await this.change(state => {
      state.inventory = inventory;
      if(!state.groupMigrationV1){
        const old=(state.telegram??[]).find(s=>s.kind==="comments"&&s.handle.toLowerCase()==="aironically"&&s.enabled);
        if(old&&!state.telegram!.some(s=>s.kind==="group"&&(s.handle.toLowerCase()==="aironicallychat"||s.handle==="c/2210543990"))){
          state.telegram!.push({id:"tg_group_aironicallychat",kind:"group",handle:"c/2210543990",title:"Нейронично (чат)",enabled:true,addedAt:this.timestamp(),intervalMinutes:old.intervalMinutes,cursor:{},stats:{messages:0,links:0,github:0,other:0},recentOther:[]});
        }
        state.groupMigrationV1=true;
      }
      const oldGroup=state.telegram?.find(s=>s.id==="tg_group_aironicallychat"&&s.kind==="group"&&s.handle.toLowerCase()==="aironicallychat");
      if(oldGroup){oldGroup.handle="c/2210543990"; oldGroup.cursor={}; oldGroup.stats={messages:0,links:0,github:0,other:0};oldGroup.recentOther=[]; delete oldGroup.lastCheckedAt;delete oldGroup.lastOkAt;delete oldGroup.lastError;delete oldGroup.lastPoll;delete oldGroup.overflow;}
      // Comparison is derived from the current workshop catalog; research and decisions stay intact.
      for (const project of state.projects) {
        const latest = project.research.at(-1); if (!latest) continue;
        latest.comparison = compareCapabilities(latest.analysis, state, project.id);
        latest.recommendation = recommend(latest.analysis, latest.comparison, latest.snapshot, latest.upstream);
      }
      if (state.review?.status === "running") state.review.status = "queued";
      for (const job of state.jobs) if (["fetching", "analysing"].includes(job.status)) { job.status = "queued"; job.updatedAt = this.timestamp(); }
    });
    this.kick();
  }

  async catalog() { await this.init(); await this.writes; return structuredClone(this.state); }
  async capabilities() { return capabilityCatalog(await this.catalog()); }

  async enqueue(url: string, repeat = false) {
    const link = normalizeGithubUrl(url); await this.init();
    if (this.closed) throw new Error("Технорадар остановлен.");
    const result = await this.change(state => {
      let project = state.projects.find(p => p.sourceKey === link.sourceKey);
      const active = project && state.jobs.find(j => j.projectId === project!.id && ["queued", "fetching", "analysing"].includes(j.status));
      if (project && (active || !repeat)) return { projectId: project.id, jobId: active?.id ?? state.jobs.filter(j => j.projectId === project!.id).at(-1)?.id, duplicate: true };
      if (state.jobs.filter(j => ["queued", "fetching", "analysing"].includes(j.status)).length >= 20) throw new Error("Очередь заполнена (20 исследований). Дождитесь завершения.");
      const now = this.timestamp();
      if (!project) {
        project = { id: `tech_${createHash("sha256").update(link.sourceKey).digest("hex").slice(0, 24)}`, sourceType: link.sourceType, sourceKey: link.sourceKey, canonicalUrl: link.canonicalUrl, name: link.repo, createdAt: now, research: [], decisions: [], watch: { enabled: false, intervalDays: 7 } };
        state.projects.push(project);
      }
      delete project.reviewArchive;
      const job: Job = { id: randomUUID(), projectId: project.id, status: "queued", createdAt: now, updatedAt: now };
      project.watch.lastQueuedAt = now; state.jobs.push(job);
      return { projectId: project.id, jobId: job.id, duplicate: false };
    });
    this.kick(); return result;
  }

  /**
   * Links from any source (the owner, his Telegram channels, an agent): GitHub repositories go to research once per
   * source key (a repeat only adds the mention); other links are returned as unsupported, never fetched.
   */
  async intake(text: string, source: string, note?: string) {
    if (typeof text !== "string" || !text.trim() || text.length > 20_000) throw new Error("Нужен текст со ссылками (до 20 000 символов).");
    const origin = String(source ?? "").trim().slice(0, 120) || "unknown";
    const links = [...new Set((text.match(LINK) ?? []).map(link => link.replace(/[.,;:!?]+$/, "")))].slice(0, 20);
    if (!links.length) throw new Error("В тексте нет ссылок.");
    const accepted: Array<{ url: string; projectId: string; jobId?: string; duplicate: boolean }> = [], unsupported: Array<{ url: string; reason: string }> = [];
    for (const url of links) {
      let canonical: string;
      try { canonical = normalizeGithubUrl(url).canonicalUrl; }
      catch (error) { unsupported.push({ url, reason: /github\.com/i.test(url) ? errorMessage(error) : "Пока исследуются только публичные GitHub-репозитории; ссылка сохранена в ответе, не открывалась." }); continue; }
      const result = await this.enqueue(canonical);
      await this.change(state => {
        const project = this.project(state, result.projectId);
        project.mentions = [...(project.mentions ?? []).filter(item => item.source !== origin), { source: origin, at: this.timestamp(), ...(note ? { note: note.slice(0, 500) } : {}) }].slice(-20);
      });
      accepted.push({ url: canonical, ...result });
    }
    return { accepted, unsupported };
  }

  /**
   * Queue order: the listed research jobs go first, in the order given; the rest keep the arrival order.
   * Only waiting jobs can be reordered — a job already being fetched or analysed is never interrupted.
   */
  async prioritize(jobIds: string[], note?: string) {
    await this.init();
    if (this.closed) throw new Error("Технорадар остановлен.");
    const wanted = [...new Set(jobIds.map(id => String(id)))];
    const result = await this.change(state => {
      const applied: Array<{ jobId: string; projectId: string; priority: number }> = [], ignored: Array<{ jobId: string; reason: string }> = [];
      for (const [index, id] of wanted.entries()) {
        const job = state.jobs.find(item => item.id === id);
        if (!job) { ignored.push({ jobId: id, reason: "Исследование не найдено." }); continue; }
        if (job.status !== "queued") { ignored.push({ jobId: id, reason: `Исследование уже в состоянии «${job.status}»: очередь его не трогает.` }); continue; }
        job.priority = wanted.length - index; job.updatedAt = this.timestamp();
        if (note) job.priorityNote = note.slice(0, 500); else delete job.priorityNote;
        applied.push({ jobId: job.id, projectId: job.projectId, priority: job.priority });
      }
      const order = state.jobs.filter(job => job.status === "queued").slice().sort(byPriority)
        .map(job => ({ jobId: job.id, projectId: job.projectId, project: state.projects.find(p => p.id === job.projectId)?.name ?? job.projectId, priority: job.priority ?? 0 }));
      return { applied, ignored, order };
    });
    this.kick(); return result;
  }

  /** What the tile shows: real work state, not "the service process is up". */
  async health() {
    const state = await this.catalog(), now = this.now().getTime(), day = now - 86_400_000;
    const active = state.jobs.find(job => job.status === "fetching" || job.status === "analysing");
    const queued = state.jobs.filter(job => job.status === "queued");
    const waiting = queued.filter(job => job.waiting && Date.parse(job.waiting.until) > now).sort((a, b) => Date.parse(a.waiting!.until) - Date.parse(b.waiting!.until));
    const recent = (status: string) => state.jobs.filter(job => job.status === status && Date.parse(job.updatedAt) >= day);
    const failed = recent("failed").sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const lastCompletedAt = state.projects.flatMap(project => project.research.map(research => research.completedAt)).sort().at(-1) ?? null;
    const name = (job: { projectId: string }) => state.projects.find(project => project.id === job.projectId)?.name ?? job.projectId;
    const code = this.closed ? "stopped" : active ? "working" : queued.length && waiting.length === queued.length ? "waiting" : queued.length ? "working" : failed.length ? "attention" : "idle";
    return {
      state: code, active: active ? { jobId: active.id, project: name(active), status: active.status, since: active.updatedAt } : null,
      queued: queued.length, waiting: waiting[0] ? { project: name(waiting[0]), reason: waiting[0].waiting!.reason, until: waiting[0].waiting!.until, count: waiting.length } : null,
      completed24h: recent("completed").length, failed24h: failed.length,
      lastFailure: failed[0] ? { project: name(failed[0]), error: failed[0].error ?? "", at: failed[0].updatedAt } : null, lastCompletedAt,
      telegram: (state.telegram ?? []).map(source => ({ id: source.id, handle: source.handle, kind: source.kind, title: source.title ?? null, enabled: source.enabled, intervalMinutes: source.intervalMinutes, lastCheckedAt: source.lastCheckedAt ?? null, lastOkAt: source.lastOkAt ?? null, lastError: source.lastError ?? null, overflow: source.overflow ?? null, stats: source.stats, lastPoll: source.lastPoll ?? null })),
      rabbit: { pending: (state.rabbitPending ?? []).length, ...(state.rabbit ?? {}), findings: (state.rabbitFindings ?? []).slice(-20).reverse() },
      unseenChanges: state.projects.filter(project => project.notification && !project.notification.seen).length
    };
  }

  /** The owner's Telegram sources: public channel posts, or the public comment threads of a channel's chat. */
  async telegramSources() { return (await this.catalog()).telegram ?? []; }

  async addTelegramSource(url: string, kind?: TelegramKind, intervalMinutes = 360) {
    const parsed = parseTelegramSource(url, kind); await this.init();
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 10 || intervalMinutes > 1440) throw new Error("Интервал опроса: от 10 до 1440 минут.");
    const id = `tg_${parsed.kind}_${parsed.handle.toLowerCase().replace("/", "_")}`;
    const source = await this.change(state => {
      state.telegram ??= [];
      const existing = state.telegram.find(item => item.id === id || (item.kind===parsed.kind&&item.handle.toLowerCase()===parsed.handle.toLowerCase()));
      if (existing) { existing.enabled = true; existing.intervalMinutes = intervalMinutes; return existing; }
      const created: TelegramSource = { id, kind: parsed.kind, handle: parsed.handle, enabled: true, addedAt: this.timestamp(), intervalMinutes, cursor: {}, stats: { messages: 0, links: 0, github: 0, other: 0 }, recentOther: [] };
      state.telegram.push(created); return created;
    });
    await this.pollTelegram(id, true);
    return (await this.telegramSources()).find(item => item.id === source.id)!;
  }

  async setTelegramSource(id: string, patch: { enabled?: boolean; intervalMinutes?: number }) {
    await this.init();
    if (patch.intervalMinutes !== undefined && (!Number.isInteger(patch.intervalMinutes) || patch.intervalMinutes < 10 || patch.intervalMinutes > 1440)) throw new Error("Интервал опроса: от 10 до 1440 минут.");
    return this.change(state => {
      const source = (state.telegram ?? []).find(item => item.id === id); if (!source) throw new Error("Источник не найден.");
      if (patch.enabled !== undefined) source.enabled = patch.enabled;
      if (patch.intervalMinutes !== undefined) source.intervalMinutes = patch.intervalMinutes;
      return source;
    });
  }

  async removeTelegramSource(id: string) {
    await this.init();
    return this.change(state => { const before = state.telegram?.length ?? 0; state.telegram = (state.telegram ?? []).filter(item => item.id !== id); if (state.telegram.length === before) throw new Error("Источник не найден."); return { removed: id }; });
  }

  /**
   * Links the owner enters himself: GitHub repositories go straight to research (his direct order), everything else
   * goes to White Rabbit with his text, who decides whether it is an open call or a tool.
   */
  async ownerLinks(text: string, note?: string) {
    if (typeof text !== "string" || !text.trim() || text.length > 20_000) throw new Error("Нужен текст со ссылками (до 20 000 символов).");
    const links = [...new Set((text.match(LINK) ?? []).map(link => link.replace(/[.,;:!?]+$/, "")))].slice(0, 20);
    if (!links.length) throw new Error("В тексте нет ссылок.");
    const github = links.filter(isGithubRepositoryLink), other = links.filter(link => !isGithubRepositoryLink(link));
    const research = github.length ? await this.intake(github.join("\n"), "владелец", note) : { accepted: [], unsupported: [] };
    const at = this.timestamp();
    const queued = other.length ? await this.queueForRabbit(other.map(url => ({ key: `owner:${createHash("sha256").update(url).digest("hex").slice(0, 20)}`, url, source: "владелец", date: at, text: `${note ? `${note}\n` : ""}${text}`.slice(0, 1500), links: [url], addedAt: at }))) : 0;
    if (queued) void this.runRabbit().catch(() => undefined);
    return { research, rabbit: { queued, links: other } };
  }

  private async queueForRabbit(messages: RabbitMessage[]) {
    if (!messages.length) return 0;
    return this.change(state => {
      const pending = state.rabbitPending ?? [], known = new Set(pending.map(item => item.key));
      const fresh = messages.filter(item => !known.has(item.key));
      state.rabbitPending = [...pending, ...fresh].slice(-RABBIT_PENDING_LIMIT);
      return fresh.length;
    });
  }

  /** Gives the oldest waiting messages to White Rabbit; on failure they stay and he is asked again in 30 minutes. */
  async runRabbit(force = false): Promise<import("./rabbit").RabbitState | undefined> {
    // One run at a time: a second caller waits, then sees what is still pending.
    while (this.rabbitRunning) await this.rabbitRunning.catch(() => undefined);
    const run = this.rabbitOnce(force);
    this.rabbitRunning = run;
    try { return await run; } finally { if (this.rabbitRunning === run) this.rabbitRunning = undefined; }
  }

  private async rabbitOnce(force: boolean) {
    const state = await this.catalog(), now = this.now().getTime();
    const batch = (state.rabbitPending ?? []).slice(0, RABBIT_BATCH);
    if (!batch.length || (!force && state.rabbit?.nextTryAt && Date.parse(state.rabbit.nextTryAt) > now)) return state.rabbit;
    try {
      const result = await this.triage(batch);
      const byUrl = new Map(batch.map(item => [item.url, item]));
      const findings: RabbitFinding[] = [];
      for (const tool of result.tools) {
        const message = byUrl.get(tool.source_url);
        let researched = false;
        if (tool.verdict === "research" && isGithubRepositoryLink(tool.url)) {
          const origin = message?.source.startsWith("telegram:") || message?.source === "владелец" ? message.source : "Белый Кролик";
          researched = (await this.intake(tool.url, origin, `Белый Кролик: ${tool.why} · ${tool.source_url}`).catch(() => ({ accepted: [] }))).accepted.length > 0;
        }
        findings.push({ ...tool, at: this.timestamp(), researched });
      }
      const done = new Set(batch.map(item => item.key));
      return await this.change(saved => {
        saved.rabbitPending = (saved.rabbitPending ?? []).filter(item => !done.has(item.key));
        saved.rabbitFindings = [...(saved.rabbitFindings ?? []), ...findings].slice(-100);
        saved.rabbit = { lastAt: this.timestamp(), ok: true, model: result.model, messages: result.messages, opportunities: result.opportunities, tools: result.tools.length, notes: result.notes };
        return saved.rabbit;
      });
    } catch (failure) {
      return this.change(saved => { saved.rabbit = { ...(saved.rabbit ?? {}), lastAt: this.timestamp(), ok: false, error: errorMessage(failure).slice(0, 500), nextTryAt: new Date(now + 30 * 60_000).toISOString() }; return saved.rabbit; });
    }
  }

  /** Reads due sources (or one, when forced) and queues their new messages for White Rabbit, then asks him. */
  async pollTelegram(only?: string, force = false) {
    if (this.telegramPolling) { await this.telegramPolling.catch(() => undefined); if (!force) return; }
    const run = (async () => {
      const now = this.now().getTime();
      // A thread that overflowed one public page is checked again after an hour instead of the usual interval.
      const interval = (source: TelegramSource) => (source.overflow ? Math.min(60, source.intervalMinutes) : source.intervalMinutes) * 60_000;
      const due = ((await this.catalog()).telegram ?? []).filter(source => (only ? source.id === only : source.enabled) && (force || !source.lastCheckedAt || now - Date.parse(source.lastCheckedAt) >= interval(source)));
      for (const source of due) {
        let error: string | undefined, title: string | undefined, cursor = source.cursor, overflow: number[] = [], lastPoll: TelegramSource["lastPoll"];
        const stats = { messages: 0, links: 0, github: 0, other: 0 }, other: TelegramSource["recentOther"] = [], queue: RabbitMessage[] = [];
        try {
          const read = await readTelegramSource(source, this.telegramFetch, now);
          title = read.title; cursor = read.cursor; overflow = read.overflow; lastPoll = read.diagnostics;
          const origin = `telegram:${source.handle}${source.kind === "comments" ? ":чат" : ""}`;
          for (const message of read.messages) {
            stats.messages++; stats.links += message.links.length;
            const github = message.links.filter(isGithubRepositoryLink);
            stats.github += github.length; stats.other += message.links.length - github.length;
            for (const url of message.links.filter(link => !isGithubRepositoryLink(link))) other.push({ url, at: message.date ?? this.timestamp(), post: `https://t.me/${message.key}` });
            if ((source.kind !== "group" && message.text.trim()) || message.links.length) queue.push({ key: `tg:${message.key}`, url: `https://t.me/${message.key}`, source: origin, date: message.date, text: message.text, links: message.links, addedAt: this.timestamp() });
          }
          if(source.kind==="group"&&((await this.catalog()).rabbitPending??[]).length+queue.length>RABBIT_PENDING_LIMIT)throw new Error("Очередь Белого Кролика заполнена; курсор группы сохранён.");
          await this.queueForRabbit(queue);
        } catch (failure) { error = errorMessage(failure).slice(0, 500); }
        await this.change(state => {
          const saved = (state.telegram ?? []).find(item => item.id === source.id); if (!saved) return;
          const at = this.timestamp();
          saved.lastCheckedAt = at; if(!error || source.kind!=="group")saved.cursor = cursor; if (title) saved.title = title;
          if (error) saved.lastError = error; else { saved.lastOkAt = at; saved.lastPoll = lastPoll; delete saved.lastError; }
          if (!error) { if (overflow.length) saved.overflow = { at, posts: overflow }; else delete saved.overflow; }
          if(!error || source.kind!=="group")for (const key of Object.keys(stats) as Array<keyof typeof stats>) saved.stats[key] += stats[key];
          if(!error || source.kind!=="group")saved.recentOther = [...saved.recentOther, ...other].slice(-30);
          if(!error&&!source.lastOkAt&&source.kind==="group"&&source.handle==="c/2210543990"){const old=state.telegram?.find(s=>s.kind==="comments"&&s.handle.toLowerCase()==="aironically");if(old)old.enabled=false;}
        });
      }
      await this.runRabbit();
    })();
    this.telegramPolling = run;
    try { await run; } finally { if (this.telegramPolling === run) this.telegramPolling = undefined; }
  }

  /** The owner's analysis model: stored choice and the live lists of Codex and Claude it must come from. */
  async analysisModel() {
    const options = { ...await subscriptionModelOptions(), "gemini-free": { models: await geminiFreeTransport().models() } };
    return { choice: (await this.catalog()).analysisChoice ?? null, options };
  }

  /** Sets (or clears with null) the analysis model; the model and effort must be in the CLI's live list. */
  async setAnalysisModel(choice: { provider: RadarChoice["provider"]; model: string; effort?: string } | null) {
    await this.init();
    if (choice?.provider === "gemini-free") {
      const model = (await geminiFreeTransport().models()).find(item => item.id === choice.model);
      if (!model?.available) throw new Error(`Бесплатная модель ${choice.model} недоступна${model?.reason ? `: ${model.reason}` : ""}.`);
      if (choice.effort) throw new Error("У бесплатного Gemini нет уровней рассуждения.");
    } else if (choice) assertSubscriptionPick({ ...choice, provider: choice.provider }, await subscriptionModelOptions());
    const saved = await this.change(state => {
      // A new model may be free to run now: whatever waited for the old one is checked again at once.
      for (const job of state.jobs) if (job.status === "queued") delete job.waiting;
      if (state.review?.status === "queued") delete state.review.waiting;
      if (choice) state.analysisChoice = { provider: choice.provider, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}), updatedAt: this.timestamp() };
      else delete state.analysisChoice;
      return state.analysisChoice ?? null;
    });
    this.kick();
    return saved;
  }

  async startReview() {
    await this.init();
    if (this.closed) throw new Error("Технорадар остановлен.");
    const review = await this.change(state => {
      if (state.review && ["queued","running"].includes(state.review.status)) return state.review;
      const now=this.timestamp(); return state.review={id:randomUUID(),status:"queued",createdAt:now,updatedAt:now};
    }); this.kick(); return review;
  }
  async applyReview(id: string) {
    await this.init();
    return this.change(state => {
      const review=state.review;
      if (!review || review.id!==id || review.status!=="completed" || !review.entries) throw new Error("Ревизия не готова к применению.");
      if (review.fingerprint!==reviewFingerprint(state)) throw new Error("Каталог изменился с момента ревизии. Запусти новую ревизию.");
      for(const row of review.entries) if(row.action==="archive") {
        const p=this.project(state,row.projectId);
        if(!protectedProject(state,p)) p.reviewArchive={reviewId:id,at:this.timestamp(),reason:row.reason};
      }
      review.status="applied"; review.updatedAt=this.timestamp(); return review;
    });
  }
  async restoreReviewProject(id: string) {
    await this.init(); return this.change(state=>{const p=this.project(state,id);delete p.reviewArchive;return p;});
  }
  private async runReview() {
    const review=this.state.review; if(!review)return;
    try {
      const choice=this.state.analysisChoice, gate=await this.gate?.(choice);
      if(gate?.wait){await this.change(state=>{if(state.review?.id===review.id){state.review.status="queued";state.review.waiting={reason:gate.wait!.reason,until:new Date(gate.wait!.until).toISOString()};state.review.updatedAt=this.timestamp();}});return;}
      const snapshot=structuredClone(this.state), fingerprint=reviewFingerprint(snapshot);
      await this.change(state=>{if(state.review?.id===review.id){state.review.status="running";delete state.review.waiting;state.review.updatedAt=this.timestamp();}});
      const result=await analyseCatalogReview(snapshot,gate?.provider??choice?.provider,choice?{model:choice.model,effort:choice.effort}:{});
      await this.change(state=>{if(state.review?.id===review.id){Object.assign(state.review,{...result,status:"completed",fingerprint,updatedAt:this.timestamp()});}});
    } catch(error) {await this.change(state=>{if(state.review?.id===review.id){state.review.status="failed";state.review.error=errorMessage(error).slice(0,1000);state.review.updatedAt=this.timestamp();}});}
  }

  async recordHandoff(id: string, taskId: string, researchId: string, purpose: "integration" | "test" = "integration") {
    await this.init();
    return this.change(state => { const project = this.project(state, id); project[purpose === "test" ? "testHandoff" : "handoff"] = { taskId, researchId, at: this.timestamp() }; return project; });
  }

  async decide(id: string, status: Decision, note = "") {
    if (!["skip", "watch", "test", "review_integration"].includes(status) || typeof note !== "string" || note.length > 4000) throw new Error("Некорректное решение.");
    await this.init();
    return this.change(state => { const project = this.project(state, id); project.decisions.push({ status, note, at: this.timestamp() }); return project; });
  }
  async watch(id: string, enabled: boolean, intervalDays = 7) {
    if (typeof enabled !== "boolean" || !Number.isInteger(intervalDays) || intervalDays < 1 || intervalDays > 365) throw new Error("Интервал проверки: целое число от 1 до 365 дней.");
    await this.init();
    return this.change(state => { const project = this.project(state, id); project.watch = { ...project.watch, enabled, intervalDays, configuredByOwner: true }; return project; });
  }
  async acknowledge(id: string) {
    await this.init(); return this.change(state => { const p = this.project(state, id); if (p.notification) p.notification.seen = true; return p; });
  }
  /** Recover old HTTP GitHub links misclassified by the previous filter and research picks
   * that could not enter a full/unavailable queue. Retry only the already chosen research,
   * never the Rabbit's external inbox actions. Do not reset Telegram cursors. */
  async recoverGithubLinks() {
    const state = await this.catalog();
    const findings = (state.rabbitFindings ?? []).filter(f => f.verdict === "research" && !f.researched && isGithubRepositoryLink(f.url));
    for (const finding of findings) {
      const canonical = normalizeGithubUrl(finding.url).canonicalUrl;
      const origin = /^https:\/\/t\.me\/([A-Za-z0-9_]+)\/\d+/i.exec(finding.source_url)?.[1];
      try {
        await this.intake(canonical, origin ? `telegram:${origin}` : "Белый Кролик", `Восстановлено из решения Белого Кролика: ${finding.why} · ${finding.source_url}`);
        await this.change(saved => {
          for (const item of saved.rabbitFindings ?? []) {
            if (item.at === finding.at && item.url === finding.url && item.source_url === finding.source_url && item.verdict === "research") {
              item.url = canonical; item.researched = true;
            }
          }
        });
      } catch { /* Leave the decision intact for the next scheduled recovery. */ }
    }
    // Older Telegram history can contain links which never reached a decision.
    // Queue only those records, preserving source and not overriding an explicit "watch".
    await this.change(saved => {
      const pending = saved.rabbitPending ?? [];
      const keys = new Set(pending.map(item => item.key));
      for (const source of saved.telegram ?? []) {
        source.recentOther = (source.recentOther ?? []).filter(item => {
          if (!/^http:\/\//i.test(item.url) || !isGithubRepositoryLink(item.url)) return true;
          const link = normalizeGithubUrl(item.url);
          const hasProject = saved.projects.some(p => p.sourceKey === link.sourceKey);
          const hasDecision = (saved.rabbitFindings ?? []).some(f => isGithubRepositoryLink(f.url) && normalizeGithubUrl(f.url).sourceKey === link.sourceKey);
          if (hasProject || hasDecision) return false;
          const key = `recover-http:${createHash("sha256").update(source.id + "|" + item.post + "|" + link.sourceKey).digest("hex").slice(0, 24)}`;
          if (keys.has(key)) return false;
          if (pending.length >= RABBIT_PENDING_LIMIT) return true;
          pending.push({ key, url: item.post, source: `telegram:${source.handle}${source.kind === "comments" ? ":чат" : ""}`, date: item.at, text: "Восстановленная GitHub-ссылка из истории Telegram.", links: [link.canonicalUrl], addedAt: this.timestamp() });
          keys.add(key);
          return false;
        });
      }
      saved.rabbitPending = pending;
    });
  }

  async checkDue() {
    await this.recoverGithubLinks();
    await this.pollTelegram().catch(() => undefined);
    const state = await this.catalog();
    for (const tool of state.inventory.filter(t=>t.upstreamUrl)) {
      const link=normalizeGithubUrl(tool.upstreamUrl!);
      const existing=state.projects.find(p=>p.sourceKey===link.sourceKey);
      if(!existing){
        if(this.state.jobs.filter(j=>ACTIVE_JOB.includes(j.status)).length>=20)break;
        const added=await this.enqueue(link.canonicalUrl);
        await this.change(s=>{const p=this.project(s,added.projectId);if(!p.watch.configuredByOwner)p.watch={...p.watch,enabled:true,intervalDays:7};});
      } else if(!existing.reviewArchive&&!existing.watch.enabled&&!existing.watch.configuredByOwner&&!existing.decisions.length){
        await this.change(s=>{const p=this.project(s,existing.id);if(!p.watch.configuredByOwner)p.watch.enabled=true;});
      }
    }
    for (const project of (await this.catalog()).projects) {
      if(this.state.jobs.filter(j=>ACTIVE_JOB.includes(j.status)).length>=20)break;
      if (!project.reviewArchive && project.watch.enabled && this.now().getTime() - Date.parse(project.watch.lastQueuedAt ?? project.createdAt) >= project.watch.intervalDays * 86_400_000) await this.enqueue(project.canonicalUrl, true);
    }
  }
  startScheduler() {
    if (this.stopScheduler) return;
    this.stopScheduler = startRadarScheduler({ radars: [], onTick: () => this.checkDue() });
  }
  async drain() {
    await this.init();
    this.kick();
    while (this.worker) await this.worker;
    await this.writes;
  }
  async close() { this.closed = true; this.stopScheduler?.(); if (this.wakeTimer) clearTimeout(this.wakeTimer); try { await this.worker; await this.writes; } finally { await this.releaseLock(); } }

  private kick() {
    if (this.closed || this.worker) return;
    this.worker = Promise.resolve().then(() => this.runQueue()).finally(() => { this.worker = undefined; });
    // Errors remain visible in the job or API; prevent an unhandled rejection on a filesystem failure.
    void this.worker.catch(() => undefined);
  }
  private async runQueue() {
    while (!this.closed) {
      await this.writes;
      const nowMs = this.now().getTime();
      const due = (j: Job) => j.status === "queued" && (!j.waiting || waitEnds(j) <= nowMs);
      const review=this.state.review;
      if(review?.status==="queued" && (!review.waiting || waitEnds(review)<=nowMs)){await this.runReview();continue;}
      const job = this.state.jobs.filter(due).sort(byPriority)[0];
      if (!job) { this.wakeAt([...this.state.jobs.filter(j => j.status === "queued" && j.waiting).map(waitEnds), ...(review?.status==="queued"&&review.waiting?[waitEnds(review)]:[])]); return; }
      try {
        await this.change(state => { const j = this.job(state, job.id); j.status = j.snapshot ? "analysing" : "fetching"; j.updatedAt = this.timestamp(); });
        const project = this.project(this.state, job.projectId);
        const snapshot = job.snapshot ?? await this.collect(project.canonicalUrl, project.research.length > 0);
        await this.change(state => { const j = this.job(state, job.id); j.snapshot = snapshot; j.status = "analysing"; j.updatedAt = this.timestamp(); });
        const choice = this.state.analysisChoice;
        const gate = await this.gate?.(choice);
        if (gate?.wait) {
          // No usable subscription now: the job waits with the exact reason instead of burning a refused model call.
          await this.change(state => { const j = this.job(state, job.id); j.status = "queued"; j.waiting = { reason: gate.wait!.reason, until: new Date(gate.wait!.until).toISOString() }; j.updatedAt = this.timestamp(); });
          continue;
        }
        // The owner's model applies only to his provider; without a choice the CLI default runs, as before.
        const pick = choice && choice.provider === (gate?.provider ?? choice.provider) ? { model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) } : undefined;
        const analysed = await this.analyse(snapshot, structuredClone(this.state), gate?.provider ?? choice?.provider, pick);
        const analysis = validateAnalysis("analysis" in analysed ? analysed.analysis : analysed, snapshot);
        const hosts = this.state.inventory.filter(t=>t.upstreamUrl && normalizeGithubUrl(t.upstreamUrl).sourceKey!==project.sourceKey && analysis.capabilities.some(c=>t.capabilityIds.includes(c.id))).slice(0,3);
        const upstream: import("./types").UpstreamCheck[] = [];
        for(const host of hosts){const result=await this.inspectUpstream(host.upstreamUrl!,snapshot.name);upstream.push(matchUpstream(host,snapshot.name,result.sources,this.timestamp(),result.version,result.error));}
        const model = "analysis" in analysed ? analysed.model : { provider: "injected", model: "injected", providerCost: 0, baseCost: 0 };
        if ("analysis" in analysed && analysed.warnings) snapshot.warnings.push(...analysed.warnings);
        await this.change(state => {
          const p = this.project(state, job.projectId); const comparison = compareCapabilities(analysis, state, p.id);
          const changes = [...meaningfulChanges(p.research.at(-1), snapshot, analysis), ...upstreamChanges(p.research.at(-1)?.upstream,upstream)]; const now = this.timestamp();
          p.name = snapshot.name;
          if(upstream.length&&!p.watch.configuredByOwner&&!p.decisions.length)p.watch.enabled=true;
          p.research.push({ id: job.id, completedAt: now, snapshot, analysis, comparison, upstream, recommendation: recommend(analysis, comparison, snapshot, upstream), changes, model });
          if (changes.length) p.notification = { at: now, changes, seen: false };
          const j = this.job(state, job.id); j.status = "completed"; j.updatedAt = now; delete j.snapshot; delete j.waiting; delete j.error;
        });
      } catch (error) {
        await this.change(state => {
          const j = this.job(state, job.id), retry = (j.retries ?? 0) < RADAR_MAX_RETRIES ? radarRetryDelay(error, j.retries ?? 0) : undefined;
          j.updatedAt = this.timestamp(); j.error = errorMessage(error).slice(0, 1000);
          if (retry) { j.status = "queued"; j.retries = (j.retries ?? 0) + 1; j.waiting = { reason: retry.reason, until: new Date(this.now().getTime() + retry.delayMs).toISOString() }; }
          else { j.status = "failed"; delete j.waiting; if ((j.retries ?? 0) >= RADAR_MAX_RETRIES) j.error = `После ${j.retries} ожиданий: ${j.error}`.slice(0, 1000); }
        });
      }
    }
  }
  /** Wakes the queue when the earliest waiting job becomes due (timer is not kept alive past server shutdown). */
  private wakeAt(times: number[]) {
    if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = undefined; }
    if (this.closed || !times.length) return;
    const delay = Math.max(1000, Math.min(2_147_000_000, Math.min(...times) - this.now().getTime()));
    this.wakeTimer = setTimeout(() => { this.wakeTimer = undefined; this.kick(); }, delay);
    this.wakeTimer.unref?.();
  }
  private project(state: Catalog, id: string) { const project = state.projects.find(p => p.id === id); if (!project) throw new Error("Проект не найден."); return project; }
  private job(state: Catalog, id: string) { const job = state.jobs.find(j => j.id === id); if (!job) throw new Error("Исследование не найдено."); return job; }
  private timestamp() { return this.now().toISOString(); }
  private async acquireLock() {
    const path = join(this.directory, "catalog.lock");
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(path, "wx");
        try { await handle.writeFile(JSON.stringify({ pid: process.pid, owner: this.lockOwner })); this.ownsLock = true; } finally { await handle.close(); }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = JSON.parse(await readFile(path, "utf8")) as { pid: number };
        if (!Number.isInteger(existing.pid) || existing.pid <= 0) throw new Error("Каталог заблокирован: некорректный файл catalog.lock.");
        try { process.kill(existing.pid, 0); } catch (probe) {
          if ((probe as NodeJS.ErrnoException).code === "ESRCH") { await rm(path); continue; }
        }
        throw new Error("Каталог Технорадара уже открыт другим процессом. Живой smoke следует запускать при остановленном сервере.");
      }
    }
    throw new Error("Каталог Технорадара не удалось заблокировать.");
  }
  private async releaseLock() {
    if (!this.ownsLock) return;
    const path = join(this.directory, "catalog.lock");
    const existing = JSON.parse(await readFile(path, "utf8")) as { owner: string };
    if (existing.owner === this.lockOwner) await rm(path);
    this.ownsLock = false;
  }
  private change<T>(mutate: (state: Catalog) => T): Promise<T> {
    const operation = this.writes.then(async () => {
      const next = structuredClone(this.state); const result = mutate(next);
      const path = join(this.directory, "catalog.json"); const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      try { await copyFile(path, join(this.directory, "catalog.backup.json")); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      // No in-place fallback: a failed atomic rename must leave the last committed catalog intact.
      for (let attempt = 0; ; attempt++) {
        try { await rename(temporary, path); break; } catch (error) {
          if (!["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "") || attempt >= 5) throw error;
          await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt));
        }
      }
      this.state = next; return structuredClone(result);
    });
    this.writes = operation.catch(() => undefined); return operation;
  }
}

let shared: TechRadarService | undefined;
/**
 * Default gate: the shared quota ledger with the owner's automation limits (this is background research, not his
 * direct order). The preferred subscription first, then the other one; never a paid API. No ledger yet: no gate.
 */
export const ledgerRadarGate: RadarGate = async choice => {
  // The free channel spends no subscription quota; it only needs its own key.
  if (choice?.provider === "gemini-free") return geminiFreeApiKey() ? { provider: choice.provider } : { wait: { reason: "Нет ключа бесплатного канала Gemini: Система → API-ключи.", until: Date.now() + RADAR_RECHECK_MS } };
  const { agentOpsInstance } = await import("../../agent-ops");
  const ops = await agentOpsInstance()?.catch(() => undefined);
  if (!ops) return {};
  const preferred = preferredRadarProvider();
  // The owner's chosen model is never swapped for another provider: research waits for it instead.
  const order: RadarProvider[] = choice ? [choice.provider] : preferred === "codex-subscription" ? ["codex-subscription", "claude-subscription"] : ["claude-subscription", "codex-subscription"];
  const reasons: string[] = []; let until = Infinity;
  for (const provider of order) {
    const executor = provider === "codex-subscription" ? "codex_cli" : "claude_code";
    const availability = ops.ledger.availability(executor, "subscription");
    if (availability.usable) return { provider };
    reasons.push(`${executor}: ${availability.reason ?? "недоступен"}`);
    const retry = availability.retryAt ? Date.parse(availability.retryAt) : NaN;
    if (retry > Date.now()) until = Math.min(until, retry);
  }
  // Both subscriptions are closed and the owner named no model: the free Gemini channel takes the work, never a paid API.
  if (!choice && geminiFreeApiKey()) return { provider: "gemini-free" };
  return { wait: { reason: `Нет подписки, которой можно анализировать сейчас — ${reasons.join("; ")}`.slice(0, 600), until: Math.min(until, Date.now() + RADAR_RECHECK_MS) } };
};
export function techRadarService() { if (!shared || shared.isClosed) shared = new TechRadarService({ gate: ledgerRadarGate }); return shared; }
