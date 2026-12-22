import { createHash } from "node:crypto";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { createAgentOps } from "../src/agent-ops";
import { ActivityMonitor } from "../src/agent-ops/activity";
import { QuotaLedger } from "../src/agent-ops/quota-ledger";
import { OwnerLoginCodes, registerAgentOpsRoutes } from "../src/routes/agent-ops";

type RequestInput = { method: string; path: string; session?: string; body?: Record<string, unknown> };
const prefix = "/api/agent-ops";
const reads = new Set(["/status", "/goals", "/tasks", "/whoami", "/mode/profiles", "/workshop-performance"]);
const taskRead = /^\/tasks\/t-\d{8}-[a-f0-9]{8}(?:\/(?:log|tree|result|text-result|media-result|handoff))?$/;

export async function createPreviewQueue(apiUrl: string, directory: string, extra: Pick<NonNullable<Parameters<typeof createAgentOps>[0]>, "bridgePending" | "adapters" | "transports" | "reviewer" | "automaticTaskProcessing" | "tickMs"> = {}) {
  const workspaces = join(directory, "projects");
  await mkdir(workspaces, { recursive: true });
  return createAgentOps({
    directory: join(directory, "agent-ops"), workspaceRoots: [workspaces], apiUrl, adapters: [],
    automaticTaskProcessing: false, ledger: new QuotaLedger(),
    activity: new ActivityMonitor(async () => ({
      at: new Date().toISOString(), ok: true, totalCpuPercent: 0, processes: [], renders: [],
    }), 60_000),
    telemetry: async () => ({ memory: { totalMiB: 32768, usedMiB: 10800, freeMiB: 21968 }, cpuCount: 8, capturedAt: new Date().toISOString() }),
    ...extra,
  });
}

type PreviewProject = { id: string; path: string; title: string };
export async function openPreviewAgentOps(apiUrl: string, testDirectory?: string, projects: PreviewProject[] = []) {
  const directory = testDirectory ?? await mkdtemp(join(tmpdir(), "workshop-preview-agent-ops-"));
  const workspaces = join(directory, "projects");
  const ops = await createPreviewQueue(apiUrl, directory);
  const codes = new OwnerLoginCodes();
  const api = Fastify();
  // Preview paths are display aliases only. Neither the registered desktop libraries nor the supplied folders are read.
  const pathFor = (id: string) => join(workspaces, createHash("sha256").update(id).digest("hex"));
  registerAgentOpsRoutes(api, { ops: Promise.resolve(ops), codes, performanceProjects: async () => ({ projects: [] }),
    projectCatalog: async () => projects.map(({ id, title }) => ({ id, title, path: pathFor(id) })) });
  await api.ready();

  function handles(method: string, pathname: string) {
    if (!pathname.startsWith(prefix + "/")) return false;
    const path = pathname.slice(prefix.length);
    if (method === "GET") return reads.has(path) || taskRead.test(path);
    if (method === "PUT") return path === "/mode/watched-apps" || /^\/mode\/profiles\/[a-z]+$/.test(path);
    return method === "POST" && (path === "/project-context" || path === "/handoff/prepare" || path === "/owner-session" || /^\/mode\/profiles\/[a-z]+\/apply$/.test(path));
  }

  return {
    handles,
    owner: (session: string) => ops.registry.verifyOwnerSession(session, 0),
    async inject({ method, path, session, body }: RequestInput) {
      const url = new URL(path, apiUrl);
      if (!handles(method, url.pathname)) throw new Error("Этот маршрут исключён из тестового API.");
      if (method === "POST" && url.pathname.endsWith("/owner-session")) {
        if (body?.code !== "test-workshop") return { status: 401, body: { ok: false, error: "Тестовый код отклонён." } };
        body = { code: codes.issue() };
      }
      if (method === "POST" && (url.pathname.endsWith("/handoff/prepare") || url.pathname.endsWith("/project-context"))) {
        let workspace = body?.workspace ? workspaces : undefined;
        if (body?.projectId !== undefined && session && ops.registry.verifyOwnerSession(session, 0)) {
          const project = projects.find(row => row.id === body?.projectId && row.path === body?.workspace);
          if (!project) return { status: 409, body: { ok: false, error: "Проект не найден в тестовой библиотеке." } };
          workspace = pathFor(project.id);
          await mkdir(workspace, { recursive: true });
        }
        body = { ...body, workspace };
      }
      const response = await api.inject({
        method: method === "PUT" ? "PUT" : method === "POST" ? "POST" : "GET", url: url.pathname + url.search,
        headers: session ? { "x-snarkroute-owner-session": session } : {},
        ...(body === undefined ? {} : { payload: body }),
      });
      return { status: response.statusCode, body: response.json() };
    },
    async close() {
      await api.close();
      ops.close();
      await ops.tasks.drain();
    },
  };
}
