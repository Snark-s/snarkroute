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
      const ops = await createPreviewQueue(url, dir);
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
      const goal = await app.ops.goals.create(owner, { title: "Палитра макета" });
      await app.ops.goals.ask(goal.id, owner, { text: "Выбрать цвет?", reason: "owner_decision" });
      // The scheduled writers are tested separately. Seed inert reports and reopen the normal reader.
      const reports = ["daily_digest", "evening_digest"].map(kind => ({ id: kind, at: when, kind, text: "Тест сводки " + kind }));
      await app.ops.store.writeState("secretary", { reports });
      await app.close();
      app = await open();
      reply({ ids, goal: goal.id });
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
        const target = new URL(req.path, url);
        const path = decodeURIComponent(target.pathname).slice(prefix.length);
        assert.equal(target.origin, url);
        assert.ok(target.pathname.startsWith(prefix));
        const dialogue = "secretary/discussions/goal:" + goal.id + ":";
        const goalPath = path.startsWith(dialogue) ? path.slice(dialogue.length) : "";
        assert.ok(req.method === "GET" && (["status", "owner-questions", "secretary", "secretary/discussions"].includes(path)
            || /^[0-9a-f]{16}$/.test(goalPath) || ids.some(id => path.startsWith("secretary/discussions/task:" + id + ":")))
          || req.method === "POST" && /^[0-9a-f]{16}\/(messages|decision)$/.test(goalPath));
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
