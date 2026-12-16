import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer as createVite } from "vite";

const launcher = resolve(import.meta.dirname, "..");
const root = resolve(launcher, "../..");
const registry = JSON.parse(readFileSync(join(root, "service-endpoints.json"), "utf8"));
const { workshop_preview: ui, workshop_preview_api: api } = registry.services;
const host = "127.0.0.1";
if (registry.host !== host || ui.port === api.port ||
    Object.values(registry.services).filter(service => [ui.port, api.port].includes(service.port)).length !== 2) {
  throw new Error("Тестовые порты должны отличаться от рабочих.");
}

const origin = `http://${host}:${ui.port}`;
const apiOrigin = `http://${host}:${api.port}`;
const realTasks = process.argv.includes("--real-tasks");
if (realTasks) globalThis.fetch = async () => { throw new Error("Исходящая сеть тестового реестра отключена."); };
const projects = [{ id: "preview-project", title: "Демонстрационный проект", path: "C:/Мастерская-тест/Демонстрация", current: true }];
const realApi = realTasks ? await (async () => {
  const { tsImport } = await import(pathToFileURL(join(root, "apps/server/node_modules/tsx/dist/esm/api/index.mjs")).href);
  const { openPreviewAgentOps } = await tsImport("../../server/scripts/workshop-preview-agent-ops.ts", import.meta.url);
  return openPreviewAgentOps(apiOrigin, join(root, ".workshop-preview-data"), projects);
})() : undefined;
const startedAt = new Date().toISOString();
const ttl = Number(process.env.WORKSHOP_PREVIEW_SESSION_MS) || 8 * 60 * 60_000;
const sessions = new Map();
const requests = new Map();
const tasks = [];
const mode = { mode: "background", label: "Можно работать в фоне", source: "preview", reason: "Тестовые данные", localTime: "13:00" };
const memory = { totalMiB: 32768, usedMiB: 10800, freeMiB: 21968 };
const gpu = { name: "Тестовые данные", totalMiB: 16384, usedMiB: 2048, freeMiB: 14336, utilizationPercent: 3 };
const health = { service: "snarkroute-workshop-preview", apiVersion: 1, snarkBrowserLiveVersion: 2, backendVersion: "preview", startedAt, preview: true, realTasks };
const apps = [
  ["living-canvas", "SnarkRoute", "Рабочий стол проектов", "/snarkroute-icon.png"],
  ["boojum", "BoojumRoute", "Редактор маршрутов", "/boojumroute-icon.png"],
  ["buzha", "Бужа", "Поручения и инструменты", "/buzha-icon.png"],
  ["factory", "Фабрика", "Проекты и задачи", "/factory-icon.png"],
  ["tove", "Шорёк", "Задания и цели", "/tove-icon.png"],
  ["secretary", "Секретарь", "Вопросы владельцу", "/secretary-icon.png"],
].map(([id, name, description, icon]) => ({ id, name, description, icon, accent: "violet", url: "/", running: false }));
const catalog = [
  { id: "tools:forma", kind: "tool_group", title: "Forma", summary: "Процедурное 3D-моделирование и экспорт STL", cost: "free", resources: "CPU" },
  { id: "tools:patchy", kind: "tool_group", title: "Patchy", summary: "Графический редактор и слои PSD", cost: "free", resources: "CPU" },
].map(entry => ({ ...entry, permitted: false, status: { registered: true, discovered: false, available: false, checkedAt: startedAt, source: "Тестовая запись" }, invoke: "Тестовый каталог" }));

const reads = new Map([
  ["/health", health],
  ["/api/health", health],
  ["/api/sentinel", { enabled: false, latest: null }],
  ["/api/system/apps", { apps }],
  ["/api/system/local-runtimes", { capturedAt: startedAt, memory, gpu, runtimes: [], pressure: { level: "idle", summary: "Пример измерения" } }],
  ["/api/system/local-runtimes/logs", { services: [] }],
  ["/api/system/park", { parked: false, runtimes: [], tasks: [] }],
  ["/api/system/apps/cozyclay/status", { running: false, managed: false, status: "stopped" }],
  ["/api/models/for-node/local_video_upscale", { models: [], modelCount: 0 }],
  ["/api/agent-ops/catalog", { entries: catalog }],
]);
const protectedReads = new Map([
  ["/api/system/snarkbridge/policy", { clients: [] }],
  ["/api/system/snarkbridge/pending", { pending: [] }],
  ["/api/system/secretary/questions", { pending: 0, questions: [], checkedAt: startedAt }],
  ["/api/agent-ops/owner-questions", { questions: [], goalQuestions: [], grantRequests: [], activeGrants: [] }],
  ["/api/agent-ops/goals", { goals: [] }],
  ["/api/agent-ops/tasks", { tasks }],
  ["/api/libraries/projects", { projects }],
]);

async function bodyOf(request) {
  const preparing = new URL(request.url, apiOrigin).pathname === "/api/agent-ops/handoff/prepare";
  const limit = preparing ? 12 * 1024 * 1024 : 32_768;
  request.setEncoding("utf8");
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > limit) throw new Error("Слишком большой тестовый запрос.");
  }
  return text.trim() ? JSON.parse(text) : {};
}

async function serve(request, send) {
  if (![new URL(apiOrigin).host, new URL(origin).host].includes(request.headers.host) ||
      request.headers.origin && request.headers.origin !== origin ||
      request.headers["sec-fetch-site"] === "cross-site") {
    return send(403, { error: "Доступ разрешён из локального тестового интерфейса." });
  }
  const url = new URL(request.url, apiOrigin);
  const path = url.pathname;
  const method = request.method;
  const key = method + " " + path;
  requests.set(key, (requests.get(key) || 0) + 1);
  const session = request.headers["x-snarkroute-owner-session"];
  const authorized = typeof session === "string" && (realApi ? realApi.owner(session) : (sessions.get(session) ?? 0) > Date.now());
  if (realApi?.handles(method, path)) {
    const result = await realApi.inject({ method, path: url.pathname + url.search, session, body: method === "POST" || method === "PUT" ? await bodyOf(request) : undefined });
    return send(result.status, result.body);
  }
  if (method === "POST" && path === "/api/agent-ops/owner-session") {
    if ((await bodyOf(request)).code !== "test-workshop") return send(401, { error: "Тестовый код отклонён." });
    for (const [token, expires] of sessions) if (expires <= Date.now()) sessions.delete(token);
    const token = "preview." + randomBytes(24).toString("base64url");
    sessions.set(token, Date.now() + ttl);
    return send(200, { session: token, expiresInMs: ttl });
  }
  if ((session && !authorized) || (protectedReads.has(path) && !authorized)) {
    return send(401, { code: "BAD_OWNER_SESSION", error: "Войдите в тестовую Мастерскую." });
  }
  if (method === "GET") {
    const sample = reads.get(path) ?? protectedReads.get(path);
    if (sample) return send(200, sample);
    if (path === "/api/workshop-preview/requests") return send(200, { requests: Object.fromEntries(requests) });
    const identity = { kind: authorized ? "owner" : "anonymous" };
    if (path === "/api/agent-ops/whoami") return send(200, { identity, mode });
    if (path === "/api/agent-ops/status") return send(200, { identity, mode, manual: null, ownerApps: [],
      resources: { gpu, memory, cpuCount: 8 }, tasks: authorized ? tasks.map(task => ({ ...task, attempts: task.attempts.length, depth: 0 })) : [], queue: { counts: {}, active: 0 },
      schedule: [], executors: [], leases: [], locks: [] });
    const entry = catalog.find(item => path === "/api/agent-ops/catalog/" + encodeURIComponent(item.id));
    if (entry) return send(200, { entry });
    const task = authorized ? tasks.find(item => path === "/api/agent-ops/tasks/" + item.id || path === "/api/agent-ops/tasks/" + item.id + "/log") : undefined;
    if (task && path.endsWith("/log")) return send(200, { log: "" });
    if (task) return send(200, { task, events: [] });
    return send(503, { error: "Для этого раздела пока нет тестовых данных." });
  }
  if (method === "POST" && authorized && path === "/api/libraries/projects/pick-folder") {
    return send(200, { path: "C:/Мастерская-тест/Новый проект" });
  }
  if (method === "POST" && authorized && path === "/api/libraries/projects/add") {
    const { path: folder } = await bodyOf(request);
    if (typeof folder !== "string" || !folder.trim()) return send(400, { error: "Укажите путь проекта." });
    const existing = projects.find(project => project.path === folder);
    if (!existing) projects.push({ id: "preview-" + randomBytes(4).toString("hex"), title: folder.split(/[\\\\/]/).filter(Boolean).at(-1), path: folder, current: false });
    return send(200, { projects });
  }
  if (method === "POST" && authorized && path === "/api/agent-ops/project-context") {
    const { projectId, workspace } = await bodyOf(request);
    const project = projects.find(row => row.id === projectId && row.path === workspace);
    if (!project) return send(404, { error: "Нет такого тестового проекта." });
    const linked = tasks.filter(row => row.projectId === projectId);
    return send(200, { context: { project, entries: [], files: [], warnings: ["Демонстрация без доступа к файлам."],
      prompt: project.title, totalTasks: linked.length, tasks: linked.map(row => ({ ...row, attempts: row.attempts.length })) } });
  }
  if (method === "POST" && path === "/api/agent-ops/handoff/prepare" && authorized) {
    const input = await bodyOf(request);
    if (input.attachments?.length || input.links?.length || input.deadline) {
      return send(400, { error: "Для материалов и срока нужен стенд с временной очередью (--real-tasks)." });
    }
    if (input.projectId != null && !projects.some(row => row.id === input.projectId && row.path === input.workspace)) {
      return send(409, { error: "Проект не найден в тестовой библиотеке." });
    }
    const goal = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (!goal) return send(400, { error: "Опишите поручение." });
    const previous = input.idempotencyKey && tasks.find(task => task.spec.idempotencyKey === input.idempotencyKey);
    if (previous) return send(200, { taskId: previous.id, state: previous.state, status: previous.handoff.status, deduplicated: true });
    const now = new Date().toISOString();
    const task = { id: "test-" + randomBytes(6).toString("hex"), title: goal.slice(0, 100), state: "queued",
      reason: "Готова к передаче", agentId: "owner", priority: input.priority ?? 50, createdAt: now, updatedAt: now, attempts: [],
      projectId: input.projectId, workdir: input.workspace, spec: { goal, workspace: input.workspace, projectId: input.projectId, dispatch: "manual", idempotencyKey: input.idempotencyKey }, handoff: { manual: true, status: { code: "ready_to_dispatch", label: "Готова к передаче" }, last: null } };
    tasks.unshift(task);
    return send(201, { taskId: task.id, state: task.state, status: task.handoff.status, deduplicated: false });
  }
  return send(403, { error: "Действие не подключено в тестовой Мастерской." });
}

const backend = createServer((request, response) => {
  const send = (status, body) => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify({ ok: status < 400, ...body }));
  };
  void serve(request, send).catch(() => {
    if (!response.headersSent) send(400, { error: "Не удалось прочитать тестовый запрос." });
    else response.end();
  });
});

const vite = await createVite({
  root: launcher,
  envFile: false,
  define: {
    "import.meta.env.VITE_API_BASE_URL": JSON.stringify(origin),
    "import.meta.env.VITE_LAUNCHER_CONTROL_PORT": JSON.stringify(String(ui.port)),
    "import.meta.env.VITE_WORKSHOP_PREVIEW": JSON.stringify("1"),
  },
  server: {
    host, port: ui.port, strictPort: true,
    fs: { strict: true, allow: [launcher, join(root, "node_modules"), join(root, "apps/snarkroute/public")] },
    proxy: { "/api/": apiOrigin },
    headers: {
      "Content-Security-Policy": `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws://${host}:${ui.port}; object-src 'none'; frame-src 'none'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'`,
    },
  },
});
try {
  await new Promise((resolve, reject) => { backend.once("error", reject); backend.listen(api.port, host, resolve); });
  await vite.listen();
  console.log(`Тестовая Мастерская: ${origin}/`);
} catch (error) {
  backend.close();
  await vite.close();
  await realApi?.close();
  throw error;
}
async function close() {
  backend.close();
  await vite.close();
  await realApi?.close();
}
process.once("SIGINT", close);
process.once("SIGTERM", close);
