/**
 * D-28: HTTP surface of the owner's dispatch to advanced executors. The same queue, Acceptor, ledger and locks;
 * routes only translate. Preparing a task is open to any identified agent (ChatGPT via SnarkBridge, Buzha, Tech Radar);
 * sending it to an executor, and the executor settings, are the owner's.
 */
import { relative } from "node:path";
import { parseManualInputs } from "../agent-ops/handoff-files";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { spawn } from "node:child_process";
import { filePreview, fileVersions, PROJECT_OPENABLE, projectContext, projectFile, projectRoute, searchProject } from "../agent-ops/project-context";
import { cardPatch, projectCards, saveProjectCard } from "../agent-ops/project-cards";
import { showInExplorer } from "../agent-ops/open-file";
import type { ProjectCatalog } from "../libraries/project-sources";
import type { AgentOps } from "../agent-ops";
import { AgentOpsError, type DispatchRequest } from "../agent-ops/tasks";
import type { AgentIdentity, HandoffCard, TaskSpec } from "../agent-ops/types";

type Handler = (fn: (ops: AgentOps, identity: AgentIdentity, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type OwnerOnly = (identity: AgentIdentity, what: string) => void;
const ROOT = "/api/agent-ops";

export type PrepareInput = { runWhen?: unknown; evidenceFiles?: unknown; deadline?: unknown; title?: unknown; summary?: unknown; why?: unknown; benefit?: unknown; expectedResult?: unknown; doneCriteria?: unknown; priority?: unknown; prompt?: unknown; workspace?: unknown; source?: unknown; idempotencyKey?: unknown; kind?: unknown; isolation?: unknown; review?: unknown; resultFormat?: unknown };

const text = (value: unknown, max: number) => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;

const FORMATS = ["png", "jpg", "jpeg", "webp", "gif", "mp4", "webm", "mp3", "wav", "ogg", "pdf", "md", "txt", "csv", "json", "yaml", "yml", "docx", "xlsx", "pptx", "svg", "psd", "blend", "glb", "stl", "html"];
/** «PNG или таблица XLSX» → png, xlsx. Words that name no known format stay a wish for the reviewer. */
export function resultFormats(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return FORMATS.filter(format => new RegExp(`(^|[^a-z0-9])\\.?${format}([^a-z0-9]|$)`, "i").test(value));
}

/** A prepared task for the owner: card + prompt, «Готова к передаче», never run by a weaker model on its own. */
export function preparedTaskSpec(input: PrepareInput): TaskSpec {
  const title = text(input.title, 200);
  const prompt = typeof input.prompt === "string" ? input.prompt : undefined;
  if (!title) throw new AgentOpsError("BAD_SPEC", "Нужно краткое название задачи (title).", {}, 400);
  if (!prompt?.trim()) throw new AgentOpsError("BAD_SPEC", "Нужен готовый промпт для исполнителя (prompt).", {}, 400);
  if (input.deadline !== undefined && (typeof input.deadline !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(input.deadline) || !Number.isFinite(Date.parse(input.deadline)))) {
    throw new AgentOpsError("BAD_SPEC", "Проверьте срок поручения.", {}, 400);
  }
  if (Array.isArray(input.doneCriteria) && (input.doneCriteria.length > 30 || input.doneCriteria.some(item => typeof item !== "string" || item.trim().length > 1000))) {
    throw new AgentOpsError("BAD_SPEC", "Укажите до 30 критериев длиной до 1 000 символов каждый.", {}, 400);
  }
  const paths = input.evidenceFiles;
  if (paths !== undefined && (!Array.isArray(paths) || paths.length > 12 || paths.some(p => typeof p !== "string" || !p.trim() || p.length > 400 || /[:\\\r\n]/.test(p) || p.startsWith("/") || p.split("/").some((part:string)=>part.startsWith("."))))) throw new AgentOpsError("BAD_SPEC", "Нужны относительные пути файлов проверки.", {}, 400);
  const doneCriteria = Array.isArray(input.doneCriteria) ? input.doneCriteria.map(item => text(item, 1000)).filter((item): item is string => Boolean(item)).slice(0, 30) : undefined;
  const priority = ["low", "normal", "high", "urgent"].includes(String(input.priority)) ? input.priority as HandoffCard["priority"] : undefined;
  const card: HandoffCard = { title, summary: text(input.summary, 4000), why: text(input.why, 4000), benefit: text(input.benefit, 4000), expectedResult: text(input.expectedResult, 4000),
    ...(doneCriteria?.length ? { doneCriteria } : {}), ...(priority ? { priority } : {}), source: text(input.source, 300) };
  const formats = resultFormats(input.resultFormat);
  const wishes = doneCriteria?.length ? doneCriteria : [card.expectedResult || title];
  const kind = ["code_edit", "code_review", "text", "analysis"].includes(String(input.kind)) ? input.kind as "code_edit" : "code_edit";
  return {
    title, goal: [title, card.summary].filter(Boolean).join("\n\n"), expectedResult: card.expectedResult, acceptance: doneCriteria,
    ...(Array.isArray(paths) && paths.length ? { checks: paths.map(path=>({type:"file_content" as const,path})), acceptance: doneCriteria?.length ? doneCriteria : [card.expectedResult || title] } : {}),
    // A named format is checked by the file itself, apart from the wishes a reviewer reads.
    ...(formats.length && !(Array.isArray(paths) && paths.length) ? { checks: [{ type: "result_format" as const, extensions: formats }],
      criteria: [...wishes.slice(0, 29).map((description, index) => ({ id: `criterion-${index + 1}`, description, required: true, review: "model" as const })), { id: "format", description: `Файл результата в формате ${formats.join(" или ")}`, required: true, review: "machine" as const, checkIndexes: [0] }] } : {}),
    ...(input.review === "strong" ? { review: { forceStrong: true } } : {}),
    dispatch: "manual", handoff: { card, prompt }, ...(input.runWhen === "computer_free" ? { runWhen: "computer_free" as const } : {}),
    ...(typeof input.deadline === "string" ? { deadline: input.deadline } : {}),
    requirements: { kind, quality: "high" }, permissions: { fileWrite: kind === "code_edit", shell: "tests", network: false },
    priority: priority === "urgent" ? 90 : priority === "high" ? 70 : priority === "low" ? 30 : 50,
    ...(text(input.workspace, 1000) ? { workspace: text(input.workspace, 1000) } : {}),
    ...(input.isolation === "worktree" || input.isolation === "shared" ? { isolation: input.isolation } : {}),
    ...(text(input.idempotencyKey, 200) ? { idempotencyKey: text(input.idempotencyKey, 200) } : {})
  };
}

export function parseDispatchRequest(body: Record<string, unknown>): DispatchRequest {
  const executor = text(body.executor, 80), model = text(body.model, 200), requestKey = text(body.requestKey, 120);
  if (!executor || !model) throw new AgentOpsError("BAD_REQUEST", "Нужны исполнитель (executor) и модель (model). «По умолчанию» — тоже явный выбор модели.", {}, 400);
  if (!requestKey) throw new AgentOpsError("BAD_REQUEST", "Нужен requestKey: защита от повторной отправки.", {}, 400);
  const permissions = body.permissions && typeof body.permissions === "object" ? body.permissions as { shell?: unknown; network?: unknown } : undefined;
  const shell = ["none", "tests", "workspace"].includes(String(permissions?.shell)) ? permissions!.shell as "none" | "tests" | "workspace" : undefined;
  const mode = body.mode === "queue" ? "queue" : "now";
  return { executor, model, requestKey, mode, effort: text(body.effort, 40), prompt: typeof body.prompt === "string" && body.prompt.trim() ? body.prompt : undefined,
    workspace: text(body.workspace, 1000), isolation: body.isolation === "worktree" || body.isolation === "shared" ? body.isolation : undefined,
    permissions: permissions ? { ...(shell ? { shell } : {}), ...(typeof permissions.network === "boolean" ? { network: permissions.network } : {}) } : undefined,
    timeoutMinutes: typeof body.timeoutMinutes === "number" && Number.isFinite(body.timeoutMinutes) ? body.timeoutMinutes : undefined };
}

export function registerAdvancedDispatchRoutes(app: FastifyInstance, handle: Handler, ownerOnly: OwnerOnly,
  projectCatalog: ProjectCatalog = async () => (await import("../libraries/service")).projectLocations(),
  showFile: (path: string) => void = path => { spawn("explorer.exe", ["/select,", path], { detached: true, stdio: "ignore" }).unref(); },
  openFile: (path: string) => void = showInExplorer) {
  const identified = (identity: AgentIdentity) => { if (identity.kind === "anonymous") throw new AgentOpsError("UNAUTHENTICATED", "Нужна идентичность агента или сессия владельца.", {}, 401); };
  const id = (request: FastifyRequest) => (request.params as { id: string }).id;
  const body = (request: FastifyRequest) => (request.body ?? {}) as Record<string, unknown>;

  app.get(`${ROOT}/advanced-executors`, handle(async (ops, identity, request) => {
    identified(identity);
    const refresh = (request.query as { refresh?: string }).refresh === "1";
    const executors = await ops.advanced.executors.views({ refresh });
    return { ok: true, executors, candidates: identity.kind === "owner" ? ops.advanced.executors.candidates(await ops.advanced.executors.list()) : [] };
  }));
  app.put(`${ROOT}/advanced-executors/:id`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Настройки продвинутых исполнителей");
    const action = body(request).action;
    if (!["add", "remove", "enable", "disable"].includes(String(action))) throw new AgentOpsError("BAD_REQUEST", "action: add, remove, enable или disable.", {}, 400);
    try { await ops.advanced.executors.change(action as "add", id(request)); } catch (error) { if (error instanceof AgentOpsError) throw error; throw new AgentOpsError("BAD_REQUEST", error instanceof Error ? error.message : String(error), {}, 400); }
    return { ok: true, executors: await ops.advanced.executors.views(), candidates: ops.advanced.executors.candidates(await ops.advanced.executors.list()) };
  }));

  app.get(`${ROOT}/tasks/:id/handoff`, handle(async (ops, identity, request) => {
    const task = ops.tasks.requireReadable(id(request), identity);
    const view = ops.tasks.handoffView(task);
    return { ok: true, taskId: task.id, ...view };
  }));
  app.get(`${ROOT}/tasks/:id/dispatch/recommendation`, handle(async (ops, identity, request) => ({ ok: true,
    recommendation: await ops.advanced.recommend(id(request), identity, (request.query as { refresh?: string }).refresh === "1") })));
  app.put(`${ROOT}/tasks/:id/handoff/prompt`, handle(async (ops, identity, request) => ({ ok: true, ...ops.tasks.handoffView(await ops.tasks.saveHandoffPrompt(id(request), identity, String(body(request).text ?? ""))) })));
  app.post(`${ROOT}/tasks/:id/handoff/continuation`, handle(async (ops, identity, request) => ({ ok: true, ...ops.tasks.handoffView(await ops.tasks.prepareContinuation(id(request), identity)) })));
  app.post(`${ROOT}/tasks/:id/handoff/copied`, handle(async (ops, identity, request) => ({ ok: true, ...ops.tasks.handoffView(await ops.tasks.markPromptCopied(id(request), identity)) })));

  app.post(`${ROOT}/tasks/:id/dispatch`, handle(async (ops, identity, request, reply) => {
    ownerOnly(identity, "Отправка исполнителю");
    const { task, dispatch, deduplicated } = await ops.advanced.dispatch(id(request), identity, parseDispatchRequest(body(request)));
    return reply.code(deduplicated ? 200 : 202).send({ ok: true, deduplicated, dispatch, state: task.state, ...ops.tasks.handoffView(task) });
  }));
  app.post(`${ROOT}/tasks/:id/dispatch/withdraw`, handle(async (ops, identity, request) => ({ ok: true, ...ops.tasks.handoffView(await ops.tasks.withdrawDispatch(id(request), identity)) })));
  app.post(`${ROOT}/tasks/:id/dispatch/stop`, handle(async (ops, identity, request) => ({ ok: true, ...ops.tasks.handoffView(await ops.tasks.stopDispatch(id(request), identity)) })));

  app.post(`${ROOT}/project-route`, handle(async (ops, identity, request, reply) => {
    reply.header("Cache-Control", "no-store");
    return { ok: true, ...await projectRoute(ops, identity, body(request), projectCatalog) };
  }));

  app.post(`${ROOT}/project-context`, handle(async (ops, identity, request) => {
    return { ok: true, context: await projectContext(ops, identity, body(request), projectCatalog) };
  }));

  /** Versions of one listed material and its place in Explorer. The name must be in the project's own listing. */
  app.post(`${ROOT}/project-file`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Материалы проекта");
    const file = await projectFile(ops, identity, body(request), projectCatalog);
    if (body(request).action === "show") { showFile(file.absolute); return { ok: true }; }
    if (body(request).action === "preview") return { ok: true, ...await filePreview(file) };
    if (body(request).action === "open") {
      if (!PROJECT_OPENABLE.test(file.path)) throw new AgentOpsError("NOT_OPENABLE", "Такие файлы Мастерская сама не открывает. Покажи его в папке и реши сам.", {}, 415);
      openFile(file.absolute); return { ok: true };
    }
    return { ok: true, ...await fileVersions(file) };
  }));

  app.post(`${ROOT}/project-search`, handle(async (ops, identity, request) => ({ ok: true, ...await searchProject(ops, identity, body(request), projectCatalog) })));

  /** The owner's remarks for the tiles of the library: status, priority and date only. */
  app.get(`${ROOT}/project-cards`, handle(async (ops, identity) => {
    ownerOnly(identity, "Карточки проектов");
    return { ok: true, cards: Object.fromEntries(Object.entries(await projectCards(ops.store)).map(([key, { status, priority, deadline }]) => [key, { status, priority, deadline }])) };
  }));
  app.post(`${ROOT}/project-card`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Карточка проекта");
    const { project } = await projectContext(ops, identity, body(request), projectCatalog);
    return { ok: true, card: await saveProjectCard(ops.store, project.id, await cardPatch(body(request).card)) };
  }));
  /** A folder of the card in Explorer: only one the owner has named himself. */
  app.post(`${ROOT}/project-card/open-folder`, handle(async (ops, identity, request) => {
    ownerOnly(identity, "Папки проекта");
    const folder = (await projectCards(ops.store))[String(body(request).projectId)]?.folders?.find(path => path === body(request).folder);
    if (!folder) throw new AgentOpsError("NOT_FOUND", "Этой папки нет в карточке проекта.", {}, 404);
    openFile(folder); return { ok: true };
  }));

  /** Checks the saved result again. Never starts the executor; downloading packages needs the owner's explicit yes. */
  app.post(`${ROOT}/tasks/:id/recheck`, handle(async (ops, identity, request) => {
    identified(identity);
    return { ok: true, ...ops.tasks.handoffView(await ops.tasks.recheck(id(request), identity, { allowNetwork: body(request).allowNetwork === true })) };
  }));

  /** Merges an accepted worktree result after checking it together with the current main branch. */
  app.post(`${ROOT}/tasks/:id/integrate`, handle(async (ops, identity, request, reply) => {
    ownerOnly(identity, "Перенос результата в Мастерскую");
    return reply.code(202).send({ ok: true, ...ops.tasks.handoffView(await ops.integration.start(id(request), identity)) });
  }));

  /** ChatGPT (SnarkBridge), agents and Tech Radar put a ready prompt in the shared queue for the owner. */
  app.post(`${ROOT}/handoff/prepare`, { bodyLimit: 12 * 1024 * 1024 }, handle(async (ops, identity, request, reply) => {
    identified(identity);
    const input = body(request);
    if (input.evidenceFiles !== undefined) ownerOnly(identity, "Файлы независимой проверки");
    const spec = preparedTaskSpec(input);
    if (input.attachments !== undefined || input.links !== undefined) ownerOnly(identity, "Материалы поручения");
    const materials = parseManualInputs(input.attachments, input.links);
    if (materials) spec.handoff!.inputDigest = materials.digest;
    if (input.projectId !== undefined) ownerOnly(identity, "Контекст проекта");
    // A retry can arrive after the folder has gone offline. The receipt belongs to the original submission.
    const previous = spec.idempotencyKey ? ops.tasks.submissionFor(identity, spec.idempotencyKey) : undefined;
    if (!previous && input.projectId !== undefined) {
      const context = await projectContext(ops, identity, input, projectCatalog);
      spec.projectId = context.project.id;
      spec.workspace = context.project.path;
      spec.handoff!.prompt += "\n\n" + context.prompt;
    }
    const { task, deduplicated } = previous ? { task: previous, deduplicated: true } : await ops.tasks.submit(identity, spec, { prepareInputs: materials?.prepare });
    if (deduplicated && task.spec.handoff?.inputDigest !== materials?.digest) {
      throw new AgentOpsError("INPUT_CONFLICT", "С этим ключом уже сохранён другой набор материалов.", {}, 409);
    }
    // Also covers two simultaneous submissions that shared the in-flight request.
    if (deduplicated && (task.spec.projectId !== input.projectId || (task.spec.projectId && (!task.spec.workspace ||
        typeof input.workspace !== "string" || relative(task.spec.workspace, input.workspace))))) {
      throw new AgentOpsError("PROJECT_CONFLICT", "Этот черновик уже связан с другим проектом.", {}, 409);
    }
    return reply.code(deduplicated ? 200 : 201).send({ ok: true, deduplicated, taskId: task.id, state: task.state, reason: task.reason, status: ops.tasks.handoffView(task).status });
  }));
}
