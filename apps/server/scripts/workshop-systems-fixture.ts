/** Real HTTP handlers against a disposable store. No socket, executor, model, inbox or owner credentials. */
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import Fastify from "fastify";

/** A disposable tree where kie sources are newer than its dist, as in the worktree on 16 December 2026. */
async function stalePackageTree(root: string) {
  const old = Date.parse("2026-12-12T17:37:00Z") / 1000, edit = Date.parse("2026-12-16T14:44:00Z") / 1000;
  const files: Array<[string, number, string]> = [
    ["apps/server/package.json", old, JSON.stringify({ dependencies: { "@snarkroute/kie": "workspace:*" } })],
    ["packages/adapters/kie/package.json", old, JSON.stringify({ name: "@snarkroute/kie", main: "dist/index.js" })],
    ["packages/adapters/kie/src/index.ts", edit, "export {};"],
    ["packages/adapters/kie/dist/index.js", old, "export {};"],
  ];
  for (const [path, at, text] of files) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
    await utimes(join(root, path), at, at);
  }
  return root;
}

async function main() {
  const initial = process.cwd();
  const data = resolve(initial, "../../.workshop-preview-data");
  await mkdir(data, { recursive: true });
  const dir = await mkdtemp(join(data, "systems-"));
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
      registerAgentOpsRoutes(api, { ops: Promise.resolve(ops), codes, performanceProjects: async () =>
        ({ projects: [{ id: "edition", title: "Макет книги", path: join(dir, "projects", "book") }] }) });
      const { attachSentinel } = await import("../src/services/sentinel-runtime");
      const { operationDiagnostics } = await import("../src/services/sentinel-operations");
      const { packageBuilds } = await import("../src/services/workshop-version");
      const packageTree = await stalePackageTree(join(dir, "package-tree"));
      const control = attachSentinel(api, {
        dataDir: join(dir, "checks"), tiles: () => [], clock: async () => true,
        passportCheck: async () => ({ errors: [], warnings: [] }),
        diagnostics: async () => ({
          disk: { state: "ok", freeBytes: 32 * 1024 ** 3 }, backup: { state: "ok", verifiedAt: new Date().toISOString() },
          ...operationDiagnostics({ tasks: ops.tasks.list(), incomplete: false, locks: [{ state: "suspect" }],
            jobs: [{ lastOk: false }] }),
          server: { state: "warning", dirty: true, revision: "123456789abc" }, frontend: { state: "warning" },
          packages: await packageBuilds(packageTree),
        }),
      });
      await control.runNow();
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
      const { task } = await app.ops.tasks.submit(app.ops.registry.owner("test"), { goal: "Обложка", dispatch: "manual" });
      task.spec.projectId = "edition";
      Object.assign(task, { state: "verified", finishedAt: new Date().toISOString() });
      await app.ops.store.saveTask(task);
      await appendFile(join(app.ops.store.taskDirectory(task.id), "events.jsonl"), "{broken\n");
      reply({ ready: true });
      for await (const line of createInterface({ input: process.stdin })) {
        const req = JSON.parse(line);
        if (req.action === "restart") {
          await app.close();
          app = await open();
          reply({ persisted: app.ops.modeState(), tasks: app.ops.tasks.list().length });
          continue;
        }
        const target = new URL(req.path, url);
        assert.equal(target.origin, url);
        const path = target.pathname;
        const local = path.startsWith(prefix) ? path.slice(prefix.length) : "";
        assert.ok(req.method === "GET" && (path === "/api/sentinel" || ["status", "mode/profiles", "workshop-performance"].includes(local))
          || req.method === "POST" && /^mode\/profiles\/(night|free|render|regular|graphics|away)\/(apply|preview)$/.test(local)
          || req.method === "PUT" && local === "mode/watched-apps");
        const response = await app.api.inject({ method: req.method,
          url: path + target.search, headers: req.owner ? { "x-snarkroute-owner-session": app.session } : {},
          ...(req.body ? { payload: req.body } : {}) });
        const body = response.json();
        if (local === "status" && body.resources) {
          body.resources.gpu = { totalMiB: 8192, usedMiB: 2048, utilizationPercent: 25 };
        }
        reply({ status: response.statusCode, body });
      }
    } finally { await app.close(); }
  } finally {
    process.chdir(initial);
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
