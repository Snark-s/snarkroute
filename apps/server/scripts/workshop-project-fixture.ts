/** Disposable project library and real AgentOps HTTP handlers for the launcher check. No listening port. */
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { mkdtemp, writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import Fastify from "fastify";

async function main() {
  const initial = process.cwd();
  const sample = await readFile(resolve(initial, "../../examples/routes/debug-basic.route.yaml"), "utf8");
  const data = resolve(initial, "../../.workshop-preview-data");
  await mkdir(data, { recursive: true });
  const dir = await mkdtemp(join(data, "project-check-"));
  process.chdir(dir);
  delete process.env.SNARKROUTE_LIBRARY_PATH;
  globalThis.fetch = async () => { throw Error("Network disabled for the disposable project test"); };
  try {
    const { librariesDirectory } = await import("../src/server-paths");
    assert.equal(librariesDirectory, join(dir, "data", "libraries"));
    const { registerLibraryRoutes } = await import("../src/routes/libraries");
    const { registerAgentOpsRoutes, OwnerLoginCodes } = await import("../src/routes/agent-ops");
    const { createPreviewQueue } = await import("./workshop-preview-agent-ops");
    const root = join(dir, "projects"), first = join(root, "Маяк"), second = join(root, "Маяк-2");
    const url = "http://127.0.0.1:4518";
    // What the stand would have shown on the desktop.
    const opened: string[] = [];
    // The journey needs an order carried out: the stand's own worker instead of a model, the real queue around it.
    const received: string[] = [], journey = process.env.WORKSHOP_JOURNEY === "1";
    const workers = journey ? (await import("./workshop-journey-worker")).journeyWorkers(received) : undefined;
    const open = async () => {
      const ops = await createPreviewQueue(url, dir, workers ? { ...workers, automaticTaskProcessing: undefined, tickMs: 50 } : {});
      const api = Fastify(), codes = new OwnerLoginCodes();
      registerAgentOpsRoutes(api, { ops: Promise.resolve(ops), codes, openFolder: path => { opened.push(path); } });
      await registerLibraryRoutes(api);
      await api.ready();
      let session = "";
      return { ops,
        async close() { await api.close(); await ops.tasks.drain(); },
        async request(req: { method: "GET" | "POST"; path: string; owner?: boolean; body?: Record<string, unknown> }) {
          const login = req.path === "/api/agent-ops/owner-session";
          const payload = login ? { code: codes.issue() } : req.body;
          const res = await api.inject({
            method: req.method, url: req.path, headers: req.owner && session ? { "x-snarkroute-owner-session": session } : {},
            ...(payload === undefined ? {} : { payload }),
          });
          const body = res.json();
          if (login) {
            assert.ok(body.session);
            session = body.session;
            return { status: res.statusCode, body: { session: "fixture-owner" } };
          }
          return { status: res.statusCode, body };
        },
      };
    };
    let app = await open();
    try {
      const owner = app.ops.registry.owner("preview");
      await mkdir(join(first, "references"), { recursive: true });
      await mkdir(second, { recursive: true });
      await writeFile(join(first, "PROJECT.md"), [
        "# Описание", "Фильм про северный маяк", "# Требования", "1920×1080, PNG, имя beacon_NN",
        "# Решения", "Цвет охра", "# Отклонено", "Не использовать неон",
      ].join("\n"));
      await writeFile(join(first, "references", "маяк.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XWZsAAAAASUVORK5CYII=", "base64"));
      await writeFile(join(first, "маяк.route.yaml"), sample);
      await writeFile(join(second, "PROJECT.md"), "Посторонний проект");
      await writeFile(join(first, "result.txt"), "ok");
      const { task } = await app.ops.tasks.submit(owner, {
        goal: "Утверждённый эскиз маяка", workspace: first,
        checks: [{ type: "file_contains", path: "result.txt", text: "ok" }],
        criteria: [{ id: "proof", description: "Эскиз подтверждён", required: true, checkIndexes: [0], review: "machine" }],
      }, { inspectExisting: true });
      await app.ops.tasks.verify(task.id, owner);
      assert.equal(task.state, "verified");
      await app.ops.knowledge.note(owner, { taskId: task.id, kind: "lesson", title: "Маяк", text: "Сохранить зерно" });
      await app.ops.tasks.submit(owner, { workspace: second, goal: "Постороннее поручение", dispatch: "manual" });
      const reply = (data: unknown) => process.stdout.write("CHECK=" + JSON.stringify(data) + "\n");
      reply({ first, second, prior: task.id });
      for await (const line of createInterface({ input: process.stdin })) {
        const req = JSON.parse(line);
        if (req.action === "stop") break;
        if (req.action === "command-sample") {
          // Simulated execution evidence for the palette. No executor or system service runs here.
          const demo = await app.ops.tasks.submit(owner, { goal: "Черновик вчерашнего дня", dispatch: "manual" });
          const yesterday = new Date();
          yesterday.setDate(yesterday.getDate() - 1);
          demo.task.updatedAt = yesterday.toISOString();
          const now = new Date().toISOString();
          demo.task.attempts.push({ n: 1, executor: "claude", startedAt: now, endedAt: now, changedFiles: ["отчёт.md"] });
          Object.assign(task, { result: { ...task.result, summary: "Эскиз принят", changedFiles: ["references/маяк.png", ...(req.media ? ["demo.wav", "demo.webm"] : [])] } });
          reply({ seeded: true });
        } else if (req.action === "today-sample") {
          // «Running» is written by hand: no executor works here. The other two orders and the results are real queue records.
          await mkdir(join(first, "docs"), { recursive: true });
          await writeFile(join(first, "docs", "Смета, итог.md"), "Итого 12");
          await writeFile(join(first, "docs", "запуск.cmd"), "exit");
          const running = await app.ops.tasks.submit(owner, { goal: "Собрать ролик маяка", workspace: second, dispatch: "manual" });
          running.task.state = "running";
          running.task.executor = "claude_code";
          running.task.attempts.push({ n: 1, executor: "claude_code", startedAt: new Date().toISOString() });
          const names: Record<string, string> = { running: running.task.id };
          for (const [key, goal] of [["pause", "Поставить на паузу"], ["cancel", "Отменить ненужное"]]) names[key!] = (await app.ops.tasks.submit(owner, { goal, workspace: second, access: "read" })).task.id;
          const extra = await app.ops.tasks.submit(owner, {
            goal: "Смета маяка", workspace: first, checks: [{ type: "file_contains", path: "docs/Смета, итог.md", text: "Итого" }],
            criteria: [{ id: "sum", description: "Итог посчитан", required: true, checkIndexes: [0], review: "machine" }],
          }, { inspectExisting: true });
          await app.ops.tasks.verify(extra.task.id, owner);
          Object.assign(extra.task, { result: { ...extra.task.result, summary: "Смета готова", changedFiles: ["docs/Смета, итог.md", "docs/запуск.cmd"] } });
          reply({ ...names, result: extra.task.id, state: extra.task.state });
        } else if (req.action === "received") {
          reply({ received });
        } else if (req.action === "opened") {
          reply({ opened });
        } else if (req.action === "restart") {
          await app.close();
          app = await open();
          reply({ restarted: true });
        } else if (req.action === "revise") {
          await writeFile(join(first, "DECISIONS.md"), "Обновлённое решение для титров");
          reply({ revised: true });
        } else if (req.action === "add-second") {
          reply(await app.request({ method: "POST", path: "/api/libraries/projects/add", body: { path: second } }));
        } else {
          const allowed = ["/api/agent-ops/status", "/api/agent-ops/owner-session", "/api/agent-ops/project-context",
            "/api/agent-ops/project-route", "/api/agent-ops/project-file", "/api/agent-ops/project-card", "/api/agent-ops/project-card/open-folder", "/api/agent-ops/project-cards", "/api/agent-ops/project-search", "/api/agent-ops/handoff/prepare", "/api/libraries/projects",
            "/api/libraries/projects/add", "/api/libraries/projects/open"];
          const target = new URL(req.path, url);
          assert.ok(journey && target.pathname.startsWith("/api/agent-ops/") || allowed.includes(req.path) || (req.method === "GET" && (
            (target.pathname === "/api/agent-ops/tasks" && target.searchParams.get("view") === "commands")
            || /^\/api\/agent-ops\/tasks\/t-[a-f0-9-]+(?:\/(?:handoff|result|text-result|media-result|changes))?$/.test(target.pathname)
          )) || (req.method === "POST" && /^\/api\/agent-ops\/tasks\/t-[a-f0-9-]+\/(?:pause|cancel|owner-review|open-file|open-folder)$/.test(target.pathname)));
          // The stand never opens windows on the owner's desktop.
          if (req.path === "/api/agent-ops/project-file") assert.ok(["versions", "preview", "open", "show"].includes(req.body.action));
          if (["/api/libraries/projects/add", "/api/libraries/projects/open"].includes(req.path)) assert.equal(req.body.path, first);
          reply(await app.request(req));
        }
      }
    } finally { await app.close(); }
  } finally {
    process.chdir(initial);
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
