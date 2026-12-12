import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { localServicePort } from "./local-service-endpoints";
import { advancedPolicy, advancedCatalog } from "./unreal-advanced-policy";
import { registerLocalCommandRuntime } from "./local-runtime-registry";

export const UNREAL_TEST_PROJECT = "Y:/Приложения/Unreal-Agent-Harness/WorkshopTest";
export const UNREAL_TOOLS = ["unreal_status", "unreal_find_tools", "unreal_describe_tool", "unreal_get_current_level", "unreal_find_actors", "unreal_spawn_actor", "unreal_move_actor", "unreal_delete_actor", "unreal_capture_viewport", "unreal_epic_toolsets", "unreal_advanced_catalog", "unreal_call_tool"] as const;
type Backend = "ueagent_mcp" | "unreal_mcp";
export type EditorResult = { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean };
export type EditorClient = { call: (name: string, args: Record<string, unknown>, timeout: number) => Promise<EditorResult>; list: () => Promise<string[]>; close: () => Promise<void> };
export type EditorConnect = (backend: Backend) => Promise<EditorClient>;
async function connect(backend: Backend): Promise<EditorClient> {
  const client = new Client({ name: "snarkroute-unreal", version: "1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + localServicePort(backend) + "/mcp")), { timeout: 8000 });
    return { call: async (name, args, timeout) => await client.callTool({ name, arguments: args }, undefined, { timeout }) as EditorResult,
      list: async () => (await client.listTools(undefined, { timeout: 8000 })).tools.map(t => t.name), close: () => client.close() };
  } catch (error) { await client.close().catch(() => undefined); throw error; }
}
export function editorData(result: EditorResult): Record<string, unknown> {
  const value = result.content.find(c => c.type === "text" && c.text)?.text;
  if (!value) throw new Error("Unreal did not return structured text");
  let data: Record<string, unknown>;
  try { data = JSON.parse(value); } catch { throw new Error("Unreal returned invalid JSON"); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Unreal returned invalid object");
  if (result.isError || data.success === false || (data.readback as { verdict?: string } | undefined)?.verdict && (data.readback as { verdict?: string }).verdict !== "ok") throw new Error("Unreal refused or readback failed: " + JSON.stringify(data).slice(0, 2000));
  return data;
}
export function normalizeUnrealProject(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}
export function isWorkshopProject(path: string): boolean { return normalizeUnrealProject(path) === normalizeUnrealProject(UNREAL_TEST_PROJECT); }
export function sameUnrealProject(a: string, b: string): boolean { return normalizeUnrealProject(a) === normalizeUnrealProject(b); }
const SAFE_NAME = /^SnarkRouteTest_[A-Za-z0-9_]{1,64}$/;
const MESHES = ["Cube", "Sphere", "Cylinder", "Cone", "Plane"] as const;
export type Shape = typeof MESHES[number];
type Vec = [number, number, number];
const vec = (v: Vec) => { if (v.length !== 3 || v.some(x => !Number.isFinite(x) || Math.abs(x) > 1000000)) throw new Error("Invalid editor vector"); return v; };

export class UnrealGateway {
  private tail: Promise<unknown> = Promise.resolve();
  private selectedProject?: string;
  private selectionRevision = 0;
  constructor(private open: EditorConnect = connect, private lease: <T>(run: () => Promise<T>) => Promise<T> = async run => {
    registerLocalCommandRuntime({ id: "unreal_editor_work", label: "Unreal Editor · generation and shaders", demand: "heavy", recommendedFreeVramMiB: 1024, recommendedRamMiB: 2048 });
    const { withLocalRuntimeLease } = await import("../agent-ops");
    return withLocalRuntimeLease("unreal_editor_work", undefined, run);
  }, initialProject?: string) { this.selectedProject = initialProject; }
  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const work = this.tail.then(fn, fn);
    this.tail = work.then(() => undefined, () => undefined);
    return work;
  }
  private async session<T>(backend: Backend, fn: (c: EditorClient) => Promise<T>): Promise<T> {
    const c = await this.open(backend);
    try { return await fn(c); } finally { await c.close().catch(() => undefined); }
  }
  private async invoke(c: EditorClient, name: string, args: Record<string, unknown> = {}, timeout = 20000) {
    return c.call("call_tool", { name, arguments: args }, timeout);
  }
  private async project(c: EditorClient) {
    // Fixed read-only Python probe, never exposed as arbitrary execution.
    const d = editorData(await c.call("execute_python", { command: "import unreal; print(unreal.Paths.project_dir())" }, 15000));
    const p = (d.data as { output?: string; python_success?: boolean } | undefined);
    if (p?.python_success !== true || !p.output) throw new Error("Cannot identify Unreal project");
    return p.output.trim();
  }
  async selectProject(project: string) {
    const requestedRevision = this.selectionRevision;
    return this.queue(() => this.session("ueagent_mcp", async c => {
      const actual = await this.project(c);
      if (!sameUnrealProject(actual, project)) throw new Error("Requested project is not the currently connected Unreal project");
      if (requestedRevision !== this.selectionRevision) throw new Error("Owner selection changed during connection");
      this.selectedProject = actual; this.selectionRevision++;
      return { selectedProject: actual, revision: this.selectionRevision };
    }));
  }
  revokeProject() { this.selectedProject = undefined; this.selectionRevision++; return { selectedProject: null }; }
  selection() { return this.selectedProject ?? null; }
  private target(project: string) {
    if (!this.selectedProject || !sameUnrealProject(this.selectedProject, project)) throw new Error("Select and allow this project in Workshop → Unreal Engine first");
    return { project, revision: this.selectionRevision };
  }
  private async guard(c: EditorClient, target?: { project: string; revision: number }) {
    const project = await this.project(c);
    if (target && (!this.selectedProject || target.revision !== this.selectionRevision || !sameUnrealProject(target.project, project) || !sameUnrealProject(this.selectedProject, project))) throw new Error("Unreal project or owner selection changed; operation refused");
    const level = editorData(await this.invoke(c, "get_current_level"));
    if (level.world_type !== "Editor" || level.pie_instance !== -1) throw new Error("Expected the editor world");
    return { ...level, project };
  }
  private async lookup(c: EditorClient, name: string) {
    const d = editorData(await this.invoke(c, "find_actors_by_name", { pattern: name, match: "name", world: "editor", max_results: 100 }));
    if (d.results_truncated || !Array.isArray(d.matching_actors)) throw new Error("Actor lookup not complete");
    return (d.matching_actors as Array<Record<string, unknown>>).filter(a => a.name === name);
  }
  private ownedName(name: string) { if (!SAFE_NAME.test(name)) throw new Error("Only uniquely named SnarkRouteTest_ actors can be edited or removed"); }
  async status() {
    return this.queue(async () => {
      const ueagent = await this.session("ueagent_mcp", async c => ({ ok: true, project: await this.project(c), coreTools: await c.list() })).catch(e => ({ ok: false, error: String(e) }));
      const epic = await this.session("unreal_mcp", async c => ({ ok: true, tools: await c.list() })).catch(e => ({ ok: false, error: String(e) }));
      return { ueagent, epic, selectedProject: this.selection(), canEdit: ueagent.ok && "project" in ueagent && typeof ueagent.project === "string" && !!this.selectedProject && sameUnrealProject(ueagent.project, this.selectedProject), mutationScope: "owner-selected project; /Game/SnarkRoute assets and SnarkRouteTest_ actors", noAutoRetry: true };
    });
  }
  async discover(query: string, limit = 10) { return this.queue(() => this.session("ueagent_mcp", async c => editorData(await c.call("find_tools", { query, limit }, 20000)))); }
  async describe(name: string) { return this.queue(() => this.session("ueagent_mcp", async c => editorData(await c.call("describe_tool", { name }, 20000)))); }
  async level(project?: string) { const target = project ? this.target(project) : undefined; return this.queue(() => this.session("ueagent_mcp", c => this.guard(c,target))); }
  async find(pattern: string, project?: string) { const target = project ? this.target(project) : undefined; return this.queue(() => this.session("ueagent_mcp", async c => { const level = await this.guard(c,target); return { ...editorData(await this.invoke(c, "find_actors_by_name", { pattern, world: "editor", max_results: 100 })), project: level.project }; })); }
  async spawn(name: string, shape: Shape, location: Vec, project: string) {
    const target = this.target(project);
    this.ownedName(name); vec(location); if (!MESHES.includes(shape)) throw new Error("Unsupported mesh");
    return this.queue(() => this.session("ueagent_mcp", async c => {
      await this.guard(c,target); if ((await this.lookup(c, name)).length) throw new Error("Actor already exists; do not repeat a spawn");
      await this.guard(c,target);
      try { editorData(await this.invoke(c, "spawn_actor", { type: "StaticMeshActor", name, static_mesh: "/Engine/BasicShapes/" + shape, location, world: "editor" }, 120000)); }
      catch (e) { throw new Error("Spawn outcome may be unknown; query unreal_find_actors before any further mutation. " + String(e)); }
      const actors = await this.lookup(c, name);
      if (actors.length !== 1) throw new Error("Spawn readback missing or ambiguous");
      return { verified: true, actor: actors[0] };
    }));
  }
  async move(name: string, location: Vec, project: string) {
    const target = this.target(project);
    this.ownedName(name); vec(location);
    return this.queue(() => this.session("ueagent_mcp", async c => {
      await this.guard(c,target); if ((await this.lookup(c, name)).length !== 1) throw new Error("Actor not uniquely present");
      await this.guard(c,target);
      try { editorData(await this.invoke(c, "set_actor_transform", { name, location, world: "editor" }, 120000)); }
      catch (e) { throw new Error("Move outcome may be unknown; re-read actor, never automatically repeat. " + String(e)); }
      const actors = await this.lookup(c, name); const actual = actors[0]?.location;
      if (actors.length !== 1 || !Array.isArray(actual) || actual.length !== 3 || actual.some((v, i) => typeof v !== "number" || Math.abs(v - location[i]) > 0.01)) throw new Error("Move readback mismatch");
      return { verified: true, actor: actors[0] };
    }));
  }
  async remove(name: string, project: string) {
    const target = this.target(project);
    this.ownedName(name);
    return this.queue(() => this.session("ueagent_mcp", async c => {
      await this.guard(c,target); if ((await this.lookup(c, name)).length !== 1) throw new Error("Actor not uniquely present");
      await this.guard(c,target);
      try { editorData(await this.invoke(c, "delete_actor", { name }, 120000)); }
      catch (e) { throw new Error("Delete outcome may be unknown; re-read actor, never automatically repeat. " + String(e)); }
      if ((await this.lookup(c, name)).length) throw new Error("Actor still exists");
      return { verified: true, removed: name };
    }));
  }
  async capture(project: string) {
    const target = this.target(project);
    return this.queue(() => this.session("ueagent_mcp", async c => {
      await this.guard(c,target);
      const result = await this.invoke(c, "capture_viewport", { width: 960, return_image: true, return_base64: false }, 120000);
      editorData(result);
      // The upstream server returns a PNG/JPEG MCP image alongside JSON; do not read arbitrary filenames.
      return { ...result, content: result.content.filter(v => v.type === "text" || (v.type === "image" && ["image/png", "image/jpeg"].includes(v.mimeType ?? ""))) };
    }));
  }
  advancedCatalog() { return advancedCatalog(); }
  private async exactAssets(c: EditorClient, name: string) {
    const d = editorData(await c.call("find_assets_by_name", { search_pattern: name, max_results: 1000, wait_for_scan: true }, 30000));
    if (d.results_truncated || !Array.isArray(d.assets)) throw new Error("Asset search incomplete");
    return (d.assets as Array<Record<string, unknown>>).filter(a => typeof a.name === "string" && a.name.toLowerCase() === name.toLowerCase());
  }
  async advanced(name: string, args: Record<string, unknown>, project: string) {
    const target = this.target(project);
    const rule = advancedPolicy(name, args);
    return this.queue(() => {
      const run = () => this.session("ueagent_mcp", async c => {
        await this.guard(c,target);
        if (rule.create) {
          const found = await this.exactAssets(c, String(args[rule.create[1]]));
          if (found.length) throw new Error("Asset name already exists; use the edit/read tool, not create");
        } else if (rule.sequence) {
          const found = await this.exactAssets(c, String(args.sequence_name));
          if (found.length !== 1 || typeof found[0].path !== "string" || !found[0].path.startsWith("/Game/SnarkRoute/")) throw new Error("Sequence name must resolve uniquely inside /Game/SnarkRoute");
        }
        if (rule.actor && (await this.lookup(c, String(args.actor_name))).length !== 1) throw new Error("Actor is not uniquely present");
        const schema = editorData(await c.call("describe_tool", {name}, 20000));
        if (schema.name !== name) throw new Error("Upstream tool identity mismatch");
        await this.guard(c,target);
        try {
          const result = editorData(await this.invoke(c,name,args,rule.heavy ? 240000 : 120000));
          return { tool: name, result, verification: "Upstream result/readback; inspect corresponding read tool to verify asset content", noAutoRetry: true };
        } catch (e) {
          if (rule.read) throw e;
          throw new Error("Operation outcome may be unknown; inspect the asset/scene before retrying. " + String(e));
        }
      });
      return rule.heavy ? this.lease(run) : run();
    });
  }
  async ensureEpic(project: string) {
    const target = this.target(project);
    return this.queue(async () => {
      const probe = () => this.session("unreal_mcp", async c => (await c.list()).includes("list_toolsets")).catch(() => false);
      if (await probe()) return { ok: true, alreadyReachable: true };
      await this.session("ueagent_mcp", async c => {
        await this.guard(c,target);
        const result = editorData(await this.invoke(c,"execute_console_command",{command:"ModelContextProtocol.StartServer " + localServicePort("unreal_mcp")},30000));
        if (result.handled !== true) throw new Error("Epic MCP start command was not handled");
      });
      return { ok: await probe(), alreadyReachable: false };
    });
  }
  async epicToolsets() {
    return this.queue(() => this.session("unreal_mcp", async c => {
      const result = await c.call("list_toolsets", {}, 20000);
      if (result.isError) throw new Error("Epic list_toolsets refused");
      return result;
    }));
  }
}
export const unrealGateway = new UnrealGateway();
