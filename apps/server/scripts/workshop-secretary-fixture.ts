/** Real HTTP handlers against a disposable store. No socket, executor, model, inbox or owner credentials. */
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import Fastify from "fastify";

async function main() {
  const initial = process.cwd();
  const data = resolve(initial, "../../.workshop-preview-data");
  await mkdir(data, { recursive: true });
  const dir = await mkdtemp(join(data, "attention-"));
  process.chdir(dir);
  globalThis.fetch = async () => { throw Error("External I/O disabled"); };
  try {
    const { registerAgentOpsRoutes, OwnerLoginCodes } = await import("../src/routes/agent-ops");
    const { createPreviewQueue } = await import("./workshop-preview-agent-ops");
    const url = "http://127.0.0.1:4518";
    const prefix = "/api/agent-ops/";
    const open = async () => {
      const ops = await createPreviewQueue(url, dir, { bridgePending: () => [{ digest: "ac".repeat(32), client: "Пример", operation: "export", summary: "Тестовое разрешение", reason: "Проверить экспорт", at: "2026-12-22T10:00:00Z" }] });
      const api = Fastify(), codes = new OwnerLoginCodes();
      registerAgentOpsRoutes(api, { ops: Promise.resolve(ops), codes });
      await api.ready();
      const login = await api.inject({ method: "POST", url: prefix + "owner-session", payload: { code: codes.issue() } });
      assert.equal(login.statusCode, 200);
      return { ops, api, session: login.json().session as string,
        async close() {
          await api.close();
          ops.close();
          await ops.tasks.drain();
          await ops.store.flush();
          assert.ok(ops.tasks.list().every(t => !t.attempts.length));
        } };
    };
    let app = await open();
    const reply = (value: unknown) => process.stdout.write("CHECK=" + JSON.stringify(value) + "\n");
    try {
      const owner = app.ops.registry.owner("fixture");
      const when = new Date().toISOString();
      const ids: string[] = [];
      for (const [i, title] of ["Тираж", "Книга", "Календарь", "Ожидание GPU"].entries()) {
        const { task } = await app.ops.tasks.submit(owner, { goal: title, dispatch: "manual", handoff: { prompt: "Макет" } });
        ids.push(task.id);
        Object.assign(task, { state: "blocked", ownerQuestionAt: when, ownerReason: i === 3 ? undefined : "owner_decision",
          reason: ["Выбрать бумагу?", "Уточнить обложку?", "Выбрать даты?", "GPU"][i] });
        if (!i) task.spec.projectId = "book";
        await app.ops.store.saveTask(task);
      }
      // Two orders with the same question, for one common answer.
      const same: string[] = [];
      for (const title of ["Афиша", "Буклет"]) {
        const { task } = await app.ops.tasks.submit(owner, { goal: title, dispatch: "manual", handoff: { prompt: "Макет" } });
        same.push(task.id); Object.assign(task, { state: "verified", ownerQuestionAt: when, ownerReason: "owner_decision", reason: "Печатать на дизайнерской бумаге?" }); await app.ops.store.saveTask(task);
      }
      const goal = await app.ops.goals.create(owner, { title: "Палитра макета" });
      await app.ops.goals.ask(goal.id, owner, { text: "Выбрать цвет?", reason: "owner_decision" });
      // The scheduled writers are tested separately. Seed inert reports and reopen the normal reader.
      const reports = ["daily_digest", "evening_digest"].map(kind => ({ id: kind, at: when, kind, text: "Тест сводки " + kind }));
      await app.ops.store.writeState("secretary", { reports });
      await app.close();
      app = await open();
      reply({ ids, same, goal: goal.id });
      for await (const line of createInterface({ input: process.stdin })) {
        const req = JSON.parse(line);
        if (req.action === "restart") {
          await app.close();
          app = await open();
          const restored = app.ops.goals.require(goal.id, app.ops.registry.owner("test"));
          reply({ answers: restored.ownerAnswers?.length ?? 0, open: Boolean(restored.ownerQuestion),
            history: app.ops.secretary.discussions.list().map(d => ({ decided: d.decided, messages: d.messages })) });
          continue;
        }
        if (req.action === "same") { // the questions appear only when the check is ready for them
          for (const id of same) Object.assign(app.ops.tasks.get(id)!, { state: "blocked" }); reply({ ok: true }); continue;
        }
        if (req.action === "same-state") { reply({ tasks: same.map(id => { const task = app.ops.tasks.get(id)!; return { state: task.state, answers: task.ownerDecisions?.length ?? 0, attempts: task.attempts.length }; }), bridge: app.ops.secretary.discussions.list().filter(d => d.key.startsWith("bridge:")).map(d => ({ messages: d.messages, decided: d.decided })) }); continue; }
        const target = new URL(req.path, url);
        const path = decodeURIComponent(target.pathname).slice(prefix.length);
        assert.equal(target.origin, url);
        assert.ok(target.pathname.startsWith(prefix));
        const dialogue = "secretary/discussions/goal:" + goal.id + ":";
        const goalPath = path.startsWith(dialogue) ? path.slice(dialogue.length) : "";
        assert.ok(req.method === "GET" && (["status", "owner-questions", "secretary", "secretary/discussions"].includes(path)
            || /^[0-9a-f]{16}$/.test(goalPath) || [...ids, ...same].some(id => path.startsWith("secretary/discussions/task:" + id + ":")) || /^secretary\/discussions\/bridge:[0-9a-f]{64}$/.test(path))
          || req.method === "POST" && (/^[0-9a-f]{16}\/(messages|decision)$/.test(goalPath) || /^secretary\/discussions\/bridge:[0-9a-f]{64}\/messages$/.test(path) || same.some(id => path.startsWith("secretary/discussions/task:" + id + ":") && path.endsWith("/decision"))));
        const response = await app.api.inject({ method: req.method === "POST" ? "POST" : "GET",
          url: target.pathname + target.search, headers: req.owner ? { "x-snarkroute-owner-session": app.session } : {},
          ...(req.body ? { payload: req.body } : {}) });
        reply({ status: response.statusCode, body: response.json() });
      }
    } finally { await app.close(); }
  } finally {
    process.chdir(initial);
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
