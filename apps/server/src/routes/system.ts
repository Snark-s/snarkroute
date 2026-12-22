import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { repoRoot } from "../server-paths";
import { snarksculptStatus } from "../services/snarksculpt-workshop";
import { errorMessage } from "../services/errors";
import { readSystemUpdateStatus, updateFromGitHub } from "../services/system-update";
import { openYue2Outputs, readYue2Status, startYue2, stopYue2 } from "../services/yue2-local";
import { readBonsaiStatus, startBonsai, stopBonsai } from "../services/bonsai-local";
import { launcherControlRequest } from "../services/launcher-restart";
import { isLoopbackAddress, isLoopbackHost } from "./after-effects";
import { timingSafeEqual } from "node:crypto";
import { appMode } from "../services/env";
import { localServiceHome, localServicePort, localServiceUrl } from "../services/local-service-endpoints";
import { autonomousApps, isAutonomousAppId, readAutonomousAppStatus, registerAutonomousApps, startAutonomousApp, stopAutonomousApp, type AutonomousAppId } from "../services/autonomous-apps";
import { admissionForLocalRuntime, invalidateLocalRuntimeStatus, isLocalRuntimeId, LocalRuntimeAdmissionError, readLocalRuntimeSnapshot, readLocalRuntimeStatusSnapshot, readSnarkBridgeDisplayStatus, startLocalRuntime, stopLocalRuntime } from "../services/local-runtime-supervisor";
import { readSnarkBridgeLogs, readSnarkBridgeStatus, restartSnarkBridge } from "../services/snarkbridge-local";
import { readYAccess, requestYAccessApproval, revokeYAccess } from "../services/snarkbridge-y-access";
import { decideBridgePending, listBridgePending, readBridgePolicy, setBridgeClientLevel } from "../services/snarkbridge-policy";
import { deleteBridgeSecret, listBridgeSecrets, setBridgeSecret } from "../services/snarkbridge-secrets";
import { launchBackgroundService } from "../services/background-process";
import { cozyClayUrl, cozyClayManagedLog, cozyClayManualLog, readCozyClayStatus, startCozyClay, stopCozyClay } from "../services/cozyclay-workshop";
import { listServiceLogs, managedLogPath, readServiceLogChunk, registerServiceLogProvider, startServiceLogMaintenance, type ServiceLogSourceDef } from "../services/service-logs";
import { createStatusProbe } from "../services/status-probe-cache";
import { readComponentVersions, readWorkshopJournal, workshopApply } from "../services/workshop-apply-runtime";
import { ApplyError } from "../services/workshop-apply";
import { readSecretaryInboxQuick } from "../services/secretary-inbox";
import { registerSecretaryRoutes } from "./secretary";
import { registerBuzhaModelGateway } from "./buzha-model-gateway";
import { registerModelExposureRoutes } from "./model-exposure";
import { stopAllLocalRuntimes } from "../services/local-runtime-stop-all";
import { loadParkState, parkStatus, parkWorkshop, saveParkState, unparkWorkshop, type ParkDeps } from "../services/workshop-park";
import { agentOpsInstance, withLocalRuntimeLease } from "../agent-ops";
import { ensureStableDiffusionOnline, readStableDiffusionStatus } from "../services/stable-diffusion-local";
import { resolveHttpIdentity } from "./agent-ops";
import { AgentOpsError } from "../agent-ops/tasks";
import { patchyStatus, openPatchy } from "../services/patchy-workshop";
import { formaStatus, formaGenerate, formaArtifact, type FormaFormat } from "../services/forma-workshop";
import { openYue2Studio, readYue2StudioStatus } from "../services/yue2-studio";
import { wvyStatus, wvyGenerate } from "../services/wvy-workshop";
import { readSnarkDeployStatus, SnarkDeployBusyError, startSnarkDeployBackup } from "../services/snarkdeploy-backup";
import { designosStatus } from "../services/designos-workshop";
import { unlimitedSVGStatus, unlimitedSVGGenerate, type VectorizeInput } from "../services/unlimited-svg-workshop";

type SystemAppDefinition = {
  id: string;
  name: string;
  description: string;
  url: string;
  port: number;
  packageName?: string;
  accent: string;
  icon: string;
  /** "external": a page outside this computer (e.g. a claude.ai artifact); opened by URL, never started. */
  service?: "yue2" | "yue2_studio" | "imaginarium" | "autonomous" | "external" | "cozyclay" | "stable_diffusion";
};

/** Секретарь: the owner's decision inbox — a claude.ai page over the «Решения» sheet of the agent registry. */
export const SECRETARY_URL = process.env.SECRETARY_URL ?? "https://claude.ai/artifact/H1eVbsGgwZUGksdnciKAVu";

const launcherPort = Number(process.env.LAUNCHER_PORT ?? 5172);
const studioPort = Number(process.env.STUDIO_PORT ?? 5173);
const canvasPort = Number(process.env.SNARKROUTE_PORT ?? 5174);
const brandeshmygPort = Number(process.env.BRANDESHMYG_PORT ?? 5175);
const imaginariumPort = Number(process.env.IMAGINARIUM_PORT ?? 4870);

export const systemAppCatalog: readonly SystemAppDefinition[] = [
  { id: "living-canvas", name: "Живой холст", description: "Маршруты, модели и свободная сборка", url: `http://127.0.0.1:${canvasPort}`, port: canvasPort, packageName: "@snarkroute/snarkroute", accent: "violet", icon: "/snarkroute-icon.png" },
  { id: "boojum", name: "Boojum", description: "Редактор маршрутов и узлов", url: `http://127.0.0.1:${studioPort}`, port: studioPort, packageName: "@snarkroute/studio", accent: "amber", icon: "/boojumroute-icon.png" },
  { id: "brandeshmyg", name: "Брандешмыг", description: "Инструменты как отдельные приложения", url: `http://127.0.0.1:${brandeshmygPort}`, port: brandeshmygPort, packageName: "@snarkroute/brandeshmyg", accent: "lime", icon: "/brandeshmyg-icon.png" },
  { id: "h3", name: "H3", description: "Пространственная студия", url: `http://127.0.0.1:${studioPort}/h3`, port: studioPort, packageName: "@snarkroute/studio", accent: "cyan", icon: "/h3-studio-icon.png" },
  { id: "persona", name: "Jabberwock", description: "Продолжение задач с общей памятью", url: `http://127.0.0.1:${launcherPort}/persona`, port: launcherPort, packageName: "@snarkroute/launcher", accent: "rose", icon: "/jabberwock-icon.png" },
  // The tile opens YuE2 Studio 5.5 (desktop window, native engine); the older WSL service stays the `yue2` runtime.
  { id: "yue2", name: "YuE2 Studio", description: "Песни на локальном движке · своё окно", url: localServiceUrl("yue2_studio"), port: localServicePort("yue2_studio"), accent: "cyan", icon: "/yue2-icon.png", service: "yue2_studio" },
  { id: "stable_diffusion", name: "Stable Diffusion", description: "Генерация изображений · AUTOMATIC1111 WebUI", url: localServiceUrl("stable_diffusion"), port: localServicePort("stable_diffusion"), accent: "rose", icon: "/stable-diffusion-icon.png", service: "stable_diffusion" },
  { id: "beamish", name: "Бимиш", description: "Snark’s Imaginarium · живая графика на JavaScript", url: `http://127.0.0.1:${imaginariumPort}`, port: imaginariumPort, accent: "amber", icon: "/beamish-icon.png", service: "imaginarium" },
  { id: "snarksculpt", name: "SnarkSculpt", description: "Blender: автономная коррекция геометрии по силуэтам", url: `http://127.0.0.1:${launcherPort}/snarksculpt`, port: launcherPort, accent: "violet", icon: "hexagon" },
  { id: "cozyclay", name: "CozyClay", description: "3D-постановка сцен и камеры для AI-видео", url: cozyClayUrl(), port: localServicePort("cozyclay"), accent: "amber", icon: "hexagon", service: "cozyclay" },
  { id: "secretary", name: "Секретарь", description: "Вопросы агентов, которым нужен твой ответ", url: SECRETARY_URL, port: 0, accent: "amber", icon: "/secretary-icon.png", service: "external" },
  { id: "tove", name: "Шорёк", description: "Tove · проактивный агент: цели, намерения, действия", url: `http://127.0.0.1:${autonomousApps.tove.port}`, port: autonomousApps.tove.port, accent: "amber", icon: "/tove-icon.png", service: "autonomous" },
  { id: "factory", name: "Фабрика", description: "Factory · производство и продажа цифровых товаров", url: `http://127.0.0.1:${autonomousApps.factory.port}`, port: autonomousApps.factory.port, accent: "cyan", icon: "/factory-icon.png", service: "autonomous" },
  { id: "buzha", name: "Бужа", description: "Бюро разовых заказов: учёт, ручные задания и чат", url: `http://127.0.0.1:${autonomousApps.buzha.port}`, port: autonomousApps.buzha.port, accent: "lime", icon: "/buzha-icon.png", service: "autonomous" },
  { id: "dance2music", name: "Dance2Music", description: "Музыка из танца · обучение и эстетический отбор", url: `http://127.0.0.1:${autonomousApps.dance2music.port}`, port: autonomousApps.dance2music.port, accent: "violet", icon: "music", service: "autonomous" }
];
const launcherApp: SystemAppDefinition = { id: "launcher", name: "Мастерская", description: "Общий лаунчер", url: `http://127.0.0.1:${launcherPort}`, port: launcherPort, packageName: "@snarkroute/launcher", accent: "violet", icon: "sparkles" };

export async function registerSystemRoutes(app: FastifyInstance) {
  registerAutonomousApps();
  registerSystemLogProviders();
  startServiceLogMaintenance();
  const ports = new Map([...new Set(systemAppCatalog.map(app => app.port))].map(port =>
    [port, createStatusProbe(() => isPortListening(port), listening => listening ? 4_000 : 1_000)] as const));
  const autonomous = new Map(Object.values(autonomousApps).map(app =>
    [app.id, createStatusProbe(() => readAutonomousAppStatus(app.id), state =>
      ["working", "starting", "stopping"].includes(state.state) ? 1_500 : 5_000)] as const));
  const readAutonomousStatus = (id: AutonomousAppId) => autonomous.get(id)!.read();
  const cozyClay = createStatusProbe(readCozyClayStatus, state => state.status === "starting" ? 1_500 : 5_000);
  const beamish = createStatusProbe(readImaginariumStatus, state => state.status === "starting" ? 1_500 : 5_000);
  const stableDiffusion = createStatusProbe(readStableDiffusionStatus, 4_000);
  const yue2Studio = createStatusProbe(readYue2StudioStatus, 4_000);
  const yue2 = createStatusProbe(readYue2Status, 4_000);
  const bonsai = createStatusProbe(readBonsaiStatus, 2_000);
  const updateStatus = createStatusProbe(readSystemUpdateStatus, 5_000);
  // The process table and 34 Git checkouts are read only while the owner has the list open.
  const versions = createStatusProbe(readComponentVersions, 60_000);
  const parking = createStatusProbe(() => parkStatus({ load: loadParkState }), 2_000);
  const statusAfterAppAction = {
    onSend: async (_request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
      if (reply.statusCode !== 401 && reply.statusCode !== 403 && reply.statusCode !== 404) {
        for (const probe of [...ports.values(), ...autonomous.values(), cozyClay, beamish, stableDiffusion, yue2Studio, yue2, bonsai]) probe.invalidate();
        invalidateLocalRuntimeStatus();
      }
      return payload;
    }
  };

  const local = (request: { ip: string; hostname: string; headers: { origin?: string } }) => {
    if (appMode() !== "local" || !isLoopbackAddress(request.ip) || !isLoopbackHost(request.hostname)) return false;
    if (!request.headers.origin) return true;
    try { const origin = new URL(request.headers.origin); return origin.protocol === "http:" && isLoopbackHost(origin.hostname); } catch { return false; }
  };
  app.addHook("preHandler", async (request, reply) => {
    if (request.method === "OPTIONS") return;
    // F-07: owner-only controls. Agents keep their own paths (e.g. local-runtimes start under
    // admission and leases), so the guard lists the protected surfaces instead of all of /api/system.
    const path = request.url.split("?")[0];
    // B3: SnarkBridge policy and pending approvals are owner-only for reads too (they show commands).
    const bridgePolicy = ["/api/system/snarkbridge/policy", "/api/system/snarkbridge/pending", "/api/system/snarkbridge/secrets"].some(prefix => path.startsWith(prefix));
    const changes = path.startsWith("/api/system/changes");
    const ownerWrite = bridgePolicy || changes || ["/api/system/apps/", "/api/system/model-exposure", "/api/system/secretary/", "/api/system/restart"].some(prefix => path.startsWith(prefix));
    const ownerRead = bridgePolicy || changes || path.startsWith("/api/system/secretary/");
    if (["GET", "HEAD"].includes(request.method) ? !ownerRead : !ownerWrite) return;
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    try {
      if (ownerAuthorized(request.headers.authorization)) return;
      const agentCredential = request.headers["x-snarkroute-agent-token"] || request.headers["x-snarkroute-agent"];
      if (agentCredential) return reply.code(403).send({ ok: false, code: "OWNER_ONLY", error: "Owner authorization required." });
      const ops = await agentOpsInstance();
      const identity = ops ? resolveHttpIdentity(ops, request) : undefined;
      if (identity?.kind === "owner") return;
      return reply.code(identity?.kind === "anonymous" || !identity ? 401 : 403).send({ ok: false, code: "OWNER_ONLY", error: "Owner authorization required." });
    } catch (error) {
      if (error instanceof AgentOpsError) return reply.code(error.status).send({ ok: false, code: error.code, error: error.message });
      return reply.code(401).send({ ok: false, code: "OWNER_ONLY", error: "Owner authorization required." });
    }
  });
  registerSecretaryRoutes(app, local, undefined, async () => (await agentOpsInstance())?.secretary.discussions);
  registerBuzhaModelGateway(app);
  registerModelExposureRoutes(app, local);
  const ownerAuthorized = (authorization: string | undefined) => {
    const token = process.env.SNARKROUTE_LAUNCHER_TOKEN;
    if (!token || !authorization) return false;
    const expected = Buffer.from(`Bearer ${token}`), supplied = Buffer.from(authorization);
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
  };
  app.get("/api/system/apps/unlimited-svg/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ok:false});
    return unlimitedSVGStatus();
  });
  app.post("/api/system/apps/unlimited-svg/generate", {bodyLimit:15*1024*1024}, async (request, reply) => {
    // Owner authentication is enforced by the system preHandler, including Workshop sessions.
    if (!local(request)) return reply.code(403).send({ok:false});
    const body=request.body as VectorizeInput|undefined;
    if (!body || typeof body.imageBase64!=="string") return reply.code(400).send({ok:false,error:"Invalid image"});
    try{return await unlimitedSVGGenerate(body);}catch(e){return reply.code(503).send({ok:false,error:errorMessage(e)});}
  });
  app.get("/api/system/apps/designos/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ok:false,error:"Local client required"});
    return designosStatus();
  });
  app.get("/api/system/apps/wvy/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    return wvyStatus();
  });
  app.get("/api/system/versions", { logLevel: "warn" }, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    try { return { ok: true, ...await versions.read() }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  // «Применить изменения»: owner-only for reads too, the plan names his tasks.
  const changes = async (reply: FastifyReply, act: (apply: ReturnType<typeof workshopApply>) => Promise<object>) => {
    try {
      const ops = await agentOpsInstance();
      if (!ops) return reply.code(503).send({ ok: false, error: "Диспетчер задач выключен." });
      return { ok: true, ...await act(workshopApply(ops)) };
    } catch (error) { return reply.code(error instanceof ApplyError ? error.status : 503).send({ ok: false, ...(error instanceof ApplyError ? { code: error.code } : {}), error: errorMessage(error) }); }
  };
  app.get("/api/system/changes", { logLevel: "warn" }, (_request, reply) => changes(reply, async apply => ({ plan: await apply.plan(), run: await apply.latest() ?? null })));
  app.get("/api/system/changes/run", { logLevel: "warn" }, (_request, reply) => changes(reply, async apply => ({ run: await apply.latest() ?? null })));
  app.get("/api/system/changes/journal", { logLevel: "warn" }, (_request, reply) => changes(reply, async () => ({ entries: await readWorkshopJournal() })));
  app.post("/api/system/changes/apply", (_request, reply) => changes(reply, async apply => { const run = await apply.start(); versions.invalidate(); return { run }; }));
  app.post("/api/system/changes/cancel", (_request, reply) => changes(reply, async apply => ({ run: await apply.cancel() })));
  // SnarkDeploy: Workshop backup button (deploy/snarkdeploy/run_backup.py), polled by the tile.
  // POST is owner-only through the F-07 guard above (/api/system/apps/ prefix).
  app.get("/api/system/apps/snarkdeploy/status", { logLevel: "warn" }, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    return readSnarkDeployStatus();
  });
  app.post("/api/system/apps/snarkdeploy/backup", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    try { return await startSnarkDeployBackup(); }
    catch (error) { return reply.code(error instanceof SnarkDeployBusyError ? 409 : 503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.post("/api/system/apps/wvy/generate", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    const body = request.body as {prompt:string;previousId?:string} | undefined;
    if (!body || typeof body.prompt !== "string" || (body.previousId !== undefined && typeof body.previousId !== "string")) return reply.code(400).send({ok:false,error:"Invalid request"});
    try { return await wvyGenerate(body); } catch (e) { return reply.code(503).send({ok:false,error:errorMessage(e)}); }
  });
  app.get("/api/system/apps/forma/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ok:false});
    return formaStatus();
  });
  app.post("/api/system/apps/forma/generate", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ok:false});
    const body=request.body as {code?:string;format?:FormaFormat}|undefined;
    if(!body||typeof body.code!=="string")return reply.code(400).send({ok:false,error:"Invalid script"});
    try{return await formaGenerate(body.code,body.format);}catch(e){return reply.code(400).send({ok:false,error:errorMessage(e)});}
  });
  app.get<{Params:{id:string;format:FormaFormat}}>("/api/system/apps/forma/artifact/:id/:format", async (request, reply)=>{
    if(!local(request)||!ownerAuthorized(request.headers.authorization))return reply.code(403).send({ok:false});
    try{const data=await formaArtifact(request.params.id,request.params.format);return reply.header("Content-Disposition","attachment; filename=model."+request.params.format).type("application/octet-stream").send(data);}
    catch(e){return reply.code(404).send({ok:false,error:errorMessage(e)});}
  });
  app.get("/api/system/apps/dk-neuro/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    return (await import("../services/dk-neuro-workshop")).dkNeuroStatus();
  });
  app.post("/api/system/apps/dk-neuro/start", async (request, reply) => {
    // F-07 owner-session preHandler covers all system app mutations.
    if (!local(request)) return reply.code(403).send({ ok: false });
    try { return await (await import("../services/dk-neuro-workshop")).startDkNeuro(); }
    catch (e) { return reply.code(503).send({ ok:false,error:errorMessage(e) }); }
  });
  app.get("/api/system/apps/freehand/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    const { freehandStatus } = await import("../services/freehand-workshop");
    return freehandStatus();
  });
  app.post<{Params:{action:string}}>("/api/system/apps/freehand/:action", async (request, reply) => {
    // F-07 preHandler already authenticates owner sessions and bearer credentials.
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local client required" });
    const action = request.params.action;
    if (action !== "build" && action !== "login" && action !== "open") return reply.code(400).send({ ok: false });
    try {
      const { openFreehand } = await import("../services/freehand-workshop");
      await openFreehand(action);
      return { ok: true, launched: true };
    } catch(error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.get("/api/system/apps/patchy/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    return patchyStatus();
  });
  app.get("/api/system/apps/anymove/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    const { anymoveStatus } = await import("../services/anymove-workshop");
    return anymoveStatus();
  });
  app.post("/api/system/apps/anymove/build-rig", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    const body = request.body as { creature?: string } | undefined;
    if (!body || typeof body.creature !== "string") return reply.code(400).send({ ok: false, error: "Invalid request" });
    try { const { anymoveBuildRig } = await import("../services/anymove-workshop"); return await anymoveBuildRig({ creature: body.creature }); }
    catch (e) { return reply.code(400).send({ ok: false, error: errorMessage(e) }); }
  });
  app.post("/api/system/apps/anymove/reference", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    const body = request.body as { creature?: string } | undefined;
    if (!body || typeof body.creature !== "string") return reply.code(400).send({ ok: false, error: "Invalid request" });
    try { const { anymovePrepareReference } = await import("../services/anymove-workshop"); return await anymovePrepareReference({ creature: body.creature }); }
    catch (e) { return reply.code(400).send({ ok: false, error: errorMessage(e) }); }
  });
  app.post("/api/system/apps/anymove/train", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    const body = request.body as { creature?: string; samples?: number; epochs?: number; batch?: number } | undefined;
    if (!body || typeof body.creature !== "string") return reply.code(400).send({ ok: false, error: "Invalid request" });
    try { const { anymoveTrain } = await import("../services/anymove-workshop"); return await anymoveTrain({ ...body, creature: body.creature }); }
    catch (e) { return reply.code(400).send({ ok: false, error: errorMessage(e) }); }
  });
  app.post("/api/system/apps/anymove/generate-video", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    const body = request.body as { creature?: string; action?: string; model?: string; idempotencyKey?: string } | undefined;
    if (!body || typeof body.creature !== "string" || typeof body.action !== "string" || typeof body.idempotencyKey !== "string") return reply.code(400).send({ ok: false, error: "Invalid request" });
    try { const { anymoveGenerateVideo } = await import("../services/anymove-workshop"); return await anymoveGenerateVideo({ creature: body.creature, action: body.action, model: body.model, idempotencyKey: body.idempotencyKey }); }
    catch (e) { return reply.code(400).send({ ok: false, error: errorMessage(e) }); }
  });
  app.get<{ Params: { job: string } }>("/api/system/apps/anymove/video/:job", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    try { const { anymoveVideoJob } = await import("../services/anymove-workshop"); return await anymoveVideoJob(request.params.job); }
    catch (e) { return reply.code(400).send({ ok: false, error: errorMessage(e) }); }
  });
  app.post<{ Params: { job: string } }>("/api/system/apps/anymove/video/:job/cancel", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    try { const { anymoveCancelVideo } = await import("../services/anymove-workshop"); return await anymoveCancelVideo(request.params.job); }
    catch (e) { return reply.code(400).send({ ok: false, error: errorMessage(e) }); }
  });
  app.post("/api/system/apps/anymove/capture", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    const body = request.body as { creature?: string; video?: string; reference?: string } | undefined;
    if (!body || typeof body.creature !== "string" || typeof body.video !== "string") return reply.code(400).send({ ok: false, error: "Invalid request" });
    try { const { anymoveCapture } = await import("../services/anymove-workshop"); return await anymoveCapture({ ...body, creature: body.creature, video: body.video }); }
    catch (e) { return reply.code(400).send({ ok: false, error: errorMessage(e) }); }
  });
  app.post("/api/system/apps/anymove/solve", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    const body = request.body as { creature?: string; example?: string; captureJob?: string } | undefined;
    if (!body || typeof body.creature !== "string" || (typeof body.example !== "string" && typeof body.captureJob !== "string")) return reply.code(400).send({ ok: false, error: "Invalid request" });
    try { const { anymoveSolve } = await import("../services/anymove-workshop"); return await anymoveSolve({ creature: body.creature, example: body.example, captureJob: body.captureJob }); }
    catch (e) { return reply.code(400).send({ ok: false, error: errorMessage(e) }); }
  });
  app.post("/api/system/apps/anymove/apply", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    const body = request.body as { creature?: string; job?: string } | undefined;
    if (!body || typeof body.creature !== "string" || typeof body.job !== "string") return reply.code(400).send({ ok: false, error: "Invalid request" });
    try { const { anymoveApply } = await import("../services/anymove-workshop"); return await anymoveApply({ creature: body.creature, job: body.job }); }
    catch (e) { return reply.code(400).send({ ok: false, error: errorMessage(e) }); }
  });
  app.get<{ Params: { job: string; file: string } }>("/api/system/apps/anymove/artifact/:job/:file", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    try {
      const { anymoveArtifact, anymoveArtifactNames } = await import("../services/anymove-workshop");
      const file = anymoveArtifactNames.find(f => f === request.params.file);
      if (!file) return reply.code(404).send({ ok: false, error: "Unknown artifact" });
      const data = await anymoveArtifact(request.params.job, file);
      return reply.header("Content-Disposition", "attachment; filename=" + file).type(file.endsWith(".glb") ? "model/gltf-binary" : "application/json").send(data);
    } catch (e) { return reply.code(404).send({ ok: false, error: errorMessage(e) }); }
  });
  app.post("/api/system/apps/patchy/open", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    try { await openPatchy(); return { ok: true }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.get("/api/system/restart/ownership", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    return { ok: true, pid: process.pid };
  });
  app.get("/api/system/restart", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
    try { return await launcherControlRequest("status"); }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.post("/api/system/restart", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
    try { return reply.code(202).send(await launcherControlRequest("restart", "POST")); }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.post("/api/system/restart/shutdown", async (request, reply) => {
    if (!local(request) || !ownerAuthorized(request.headers.authorization)) return reply.code(403).send({ ok: false });
    try {
      const owner = await launcherControlRequest("status");
      if (!owner.managed || owner.serverPid !== process.pid || owner.operation?.state !== "stopping"
        || !["restart", "shutdown"].includes(owner.operation.action ?? "")) return reply.code(409).send({ ok: false, error: "Active external launcher stop command not confirmed" });
      // The owning launcher remains alive and is waiting for this exact process.
      // Fastify closes jobs, route ownership and memory before the process exits.
      // app.close() waits for open connections (e.g. long-lived MCP streams); the launcher gives up after 30 s,
      // so exit on our own well before that even if close never settles.
      const timer = setTimeout(() => {
        setTimeout(() => process.exit(0), 15_000).unref();
        void app.close().then(() => process.exit(0)).catch(error => { app.log.error(error); process.exit(1); });
      }, 100);
      timer.unref(); return reply.code(202).send({ ok: true });
    } catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.get("/api/system/bonsai", async (_request, reply) => {
    const state = await bonsai.read();
    return reply.send({ ok: state.status !== "error", ...state });
  });

  app.post("/api/system/bonsai/start", statusAfterAppAction, async (_request, reply) => {
    try {
      await startLocalRuntime('bonsai');
      return reply.code(202).send({ ok: true, ...await readBonsaiStatus() });
    } catch (error) {
      return reply.code(503).send({ ok: false, error: errorMessage(error), ...await readBonsaiStatus() });
    }
  });

  app.post("/api/system/bonsai/stop", statusAfterAppAction, async (_request, reply) => {
    try {
      return await stopBonsai();
    } catch (error) {
      return reply.code(503).send({ ok: false, error: errorMessage(error), ...await readBonsaiStatus() });
    }
  });

  app.get("/api/system/local-runtimes", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    return { ok: true, ...await readLocalRuntimeStatusSnapshot() };
  });

  app.post("/api/system/local-runtimes/stop-all", statusAfterAppAction, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required." });
    // Managed delegated tasks stop through their own executors; the owner's unrelated processes are never touched.
    const ops = await agentOpsInstance()?.catch(() => undefined);
    const tasks = ops ? await ops.tasks.cancelAllManaged(ops.registry.owner("stop-all")) : [];
    const results = await stopAllLocalRuntimes();
    return { ok: true, results, tasks };
  });

  // «Припарковать» / «Вернуть»: не отменяет, а ставит задачи на паузу и запоминает запущенные сервисы.
  let parkBusy = false;
  const buildParkDeps = async (): Promise<ParkDeps> => {
    const ops = await agentOpsInstance()?.catch(() => undefined);
    const identity = ops?.registry.owner("park");
    return {
      snapshot: readLocalRuntimeSnapshot,
      stopRuntime: id => stopLocalRuntime(id),
      startRuntime: id => startLocalRuntime(id),
      tasks: {
        list: () => ops ? ops.tasks.list({ limit: 10_000 }).map(task => ({ id: task.id, state: task.state, pauseRequestedAt: task.pauseRequestedAt })) : [],
        pause: id => ops!.tasks.pause(id, identity!),
        resume: id => ops!.tasks.resume(id, identity!)
      },
      load: () => loadParkState(),
      save: state => saveParkState(state),
      now: () => new Date().toISOString()
    };
  };
  app.get("/api/system/park", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required." });
    return { ok: true, ...await parking.read() };
  });
  for (const action of ["park", "unpark"] as const) {
    app.post(`/api/system/${action}`, statusAfterAppAction, async (request, reply) => {
      if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required." });
      if (parkBusy) return reply.code(409).send({ ok: false, error: "Парковка уже выполняется." });
      parkBusy = true;
      try {
        const deps = await buildParkDeps();
        return action === "park" ? await parkWorkshop(deps) : await unparkWorkshop(deps);
      } catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
      finally { parkBusy = false; parking.invalidate(); }
    });
  }

  // Мастерская terminals: read-only console output of local services; no command execution.
  // Polled every second, so the requests themselves stay out of the server log.
  app.get("/api/system/local-runtimes/logs", { logLevel: "warn" }, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    const [snapshot, beamishStatus, cozyClayStatus] = await Promise.all([
      readLocalRuntimeStatusSnapshot(),
      beamish.read().catch(() => undefined),
      cozyClay.read().catch(() => undefined)
    ]);
    const extras = [
      { id: "snarkroute", label: "SnarkRoute", online: true },
      { id: "beamish", label: "Beamish", ...(beamishStatus ? { online: beamishStatus.running } : {}) },
      { id: "cozyclay", label: "CozyClay", ...(cozyClayStatus ? { online: cozyClayStatus.running } : {}) }
    ];
    return { ok: true, services: listServiceLogs([...extras, ...snapshot.runtimes]) };
  });

  app.get<{ Params: { serviceId: string }; Querystring: { source?: string; cursor?: string } }>("/api/system/local-runtimes/:serviceId/logs", { logLevel: "warn" }, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    const cursor = request.query.cursor === undefined || request.query.cursor === "" ? undefined : Number(request.query.cursor);
    try {
      return { ok: true, ...readServiceLogChunk(request.params.serviceId, String(request.query.source ?? ""), cursor) };
    } catch (error) {
      return reply.code(404).send({ ok: false, error: errorMessage(error) });
    }
  });

  app.get<{ Params: { runtimeId: string }; Querystring: { intent?: string } }>("/api/system/local-runtimes/:runtimeId/admission", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    if (!isLocalRuntimeId(request.params.runtimeId)) return reply.code(404).send({ ok: false, error: "Unknown local runtime." });
    const intent = request.query.intent === "start" ? "start" : "workload";
    return { ok: true, ...await admissionForLocalRuntime(request.params.runtimeId, intent) };
  });

  app.post<{ Params: { runtimeId: string }; Body: { force?: boolean } }>("/api/system/local-runtimes/:runtimeId/start", statusAfterAppAction, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    if (!isLocalRuntimeId(request.params.runtimeId)) return reply.code(404).send({ ok: false, error: "Unknown local runtime." });
    try {
      return { ok: true, ...await startLocalRuntime(request.params.runtimeId, { force: request.body?.force === true }) };
    } catch (error) {
      if (error instanceof LocalRuntimeAdmissionError) {
        return reply.code(409).send({ ok: false, error: error.message, decision: error.decision, snapshot: await readLocalRuntimeSnapshot() });
      }
      return reply.code(503).send({ ok: false, error: errorMessage(error), snapshot: await readLocalRuntimeSnapshot() });
    }
  });

  app.post<{ Params: { runtimeId: string } }>("/api/system/local-runtimes/:runtimeId/stop", statusAfterAppAction, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    if (!isLocalRuntimeId(request.params.runtimeId)) return reply.code(404).send({ ok: false, error: "Unknown local runtime." });
    try {
      return { ok: true, ...await stopLocalRuntime(request.params.runtimeId) };
    } catch (error) {
      return reply.code(503).send({ ok: false, error: errorMessage(error), snapshot: await readLocalRuntimeSnapshot() });
    }
  });

  // SnarkBridge: start/stop go through the local runtime routes above; these add its checks, restart and logs.
  app.get("/api/system/snarkbridge/y-access", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    return { ok: true, ...readYAccess() };
  });
  app.post("/api/system/snarkbridge/y-access/request", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    try { requestYAccessApproval(); return { ok: true, pendingOwnerConfirmation: true }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.post("/api/system/snarkbridge/y-access/revoke", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false });
    try { return { ok: true, ...revokeYAccess() }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  // B3: SnarkBridge policy and the owner's one-use approvals, owner session only (guard above).
  app.get("/api/system/snarkbridge/policy", async (_request, reply) => {
    try { return { ok: true, ...readBridgePolicy() }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.post<{ Params: { id: string }; Body: { accessLevel?: number; level3ViaTunnel?: boolean } }>("/api/system/snarkbridge/policy/clients/:id", async (request, reply) => {
    try { return { ok: true, client: setBridgeClientLevel(request.params.id, request.body ?? {}) }; }
    catch (error) { return reply.code(400).send({ ok: false, error: errorMessage(error) }); }
  });
  app.get("/api/system/snarkbridge/pending", async (_request, reply) => {
    try { return { ok: true, pending: listBridgePending() }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.post<{ Params: { digest: string; decision: string } }>("/api/system/snarkbridge/pending/:digest/:decision", async (request, reply) => {
    const { digest, decision } = request.params;
    if (decision !== "approve" && decision !== "reject") return reply.code(404).send({ ok: false, error: "approve или reject." });
    try { return { ok: true, ...decideBridgePending(digest, decision) }; }
    catch (error) { return reply.code(400).send({ ok: false, error: errorMessage(error) }); }
  });
  // P-04: site passwords for agents. Values only go in (stdin of the bridge CLI), never come out.
  app.get("/api/system/snarkbridge/secrets", async (_request, reply) => {
    try { return { ok: true, secrets: await listBridgeSecrets() }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
  app.post<{ Body: { ref?: string; origins?: string[] | string; value?: string } }>("/api/system/snarkbridge/secrets", async (request, reply) => {
    try { return { ok: true, secret: await setBridgeSecret(request.body ?? {}) }; }
    catch (error) { return reply.code(400).send({ ok: false, error: errorMessage(error) }); }
  });
  app.delete<{ Params: { ref: string } }>("/api/system/snarkbridge/secrets/:ref", async (request, reply) => {
    try { return { ok: true, ...await deleteBridgeSecret(request.params.ref) }; }
    catch (error) { return reply.code(400).send({ ok: false, error: errorMessage(error) }); }
  });

  app.get("/api/system/snarkbridge", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    try { return { ok: true, ...await readSnarkBridgeDisplayStatus() }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });

  app.post("/api/system/snarkbridge/restart", statusAfterAppAction, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    try { return { ok: true, ...await restartSnarkBridge() }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error), status: await readSnarkBridgeStatus().catch(() => undefined) }); }
  });

  app.get("/api/system/snarkbridge/logs", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local SnarkRoute client required." });
    try { return { ok: true, ...readSnarkBridgeLogs() }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });

  app.get("/api/system/update/status", async (request, reply) => {
    try {
      return await updateStatus.read();
    } catch (error) {
      return reply.code(500).send({ ok: false, error: errorMessage(error) });
    }
  });

  app.post("/api/system/update", async (request, reply) => {
    try {
      return await updateFromGitHub();
    } catch (error) {
      return reply.code(400).send({ ok: false, error: errorMessage(error) });
    } finally {
      updateStatus.invalidate();
    }
  });

  app.post<{ Body: { studioPort?: number | string; snarkroutePort?: number | string } }>("/api/system/shutdown", async (request) => {
    scheduleLocalShutdown({
      studioPort: stringPort(request.body?.studioPort),
      snarkroutePort: stringPort(request.body?.snarkroutePort)
    });
    return { ok: true, message: "Shutdown requested." };
  });

  app.post<{ Body: { studioPort?: number | string } }>("/api/system/open-boojum", statusAfterAppAction, async (request) => {
    const studioPort = stringPort(request.body?.studioPort) ?? process.env.STUDIO_PORT ?? "5173";
    const url = `http://127.0.0.1:${studioPort}`;
    const open = await isPortListening(Number(studioPort));
    if (!open) startBoojumStudio(studioPort);
    return { ok: true, url, started: !open };
  });

  app.post<{ Body: { brandeshmygPort?: number | string } }>("/api/system/open-brandeshmyg", statusAfterAppAction, async (request) => {
    const brandeshmygPort = stringPort(request.body?.brandeshmygPort) ?? process.env.BRANDESHMYG_PORT ?? "5175";
    const url = `http://127.0.0.1:${brandeshmygPort}`;
    const open = await isPortListening(Number(brandeshmygPort));
    if (!open) startBrandeshmyg(brandeshmygPort);
    return { ok: true, url, started: !open };
  });

  app.get("/api/system/apps", async () => ({
    ok: true,
    apps: await Promise.all(systemAppCatalog.map(async ({ packageName: _packageName, port, service, ...entry }) => {
      if (entry.id === "snarksculpt") { const state=snarksculptStatus(); return { ...entry, running: state.installed, status: state.installed?"ready":"unavailable", generating: state.busy }; }
      if (service === "external") {
        const inbox = entry.id === "secretary" ? await readSecretaryInboxQuick() : undefined;
        return { ...entry, running: false, status: "external", generating: false, external: true,
          ...(inbox ? { pending: inbox.pending, ...(inbox.error ? { error: inbox.error } : {}) } : {}) };
      }
      if (service === "autonomous" && isAutonomousAppId(entry.id)) {
        const state = await readAutonomousStatus(entry.id);
        return { ...entry, running: state.running, status: state.state, mode: state.mode, current: state.current, generating: state.state === "working", error: state.error, controllable: true, ...(entry.id === "buzha" ? { automation: false } : {}) };
      }
      if (service === "stable_diffusion") {
        const state = await stableDiffusion.read();
        return { ...entry, running: state.online, status: state.state, error: state.error, generating: false };
      }
      if (service === "cozyclay") {
        const state = await cozyClay.read();
        return { ...entry, running: state.running, status: state.status, error: state.error, managed: state.managed, generating: false };
      }
      if (service === "yue2_studio") {
        const state = await yue2Studio.read();
        return { ...entry, running: state.running, status: state.status, error: state.error, generating: false, desktop: true };
      }
      if (service === "imaginarium") {
        const state = await beamish.read();
        return { ...entry, running: state.running, status: state.status, generating: false, error: state.error };
      }
      const state = service === "yue2" ? await yue2.read() : undefined;
      const running = state ? state.status !== "stopped" : await ports.get(port)!.read();
      return { ...entry, running, status: state?.status ?? (running ? "ready" : "stopped"), generating: state?.generating ?? false, error: state?.error };
    }))
  }));

  app.post<{ Params: { appId: string } }>("/api/system/apps/:appId/open", statusAfterAppAction, async (request, reply) => {
    const target = request.params.appId === "launcher" ? launcherApp : systemAppCatalog.find((entry) => entry.id === request.params.appId);
    if (!target) return reply.code(404).send({ ok: false, error: "Unknown local application." });
    if (target.id === "snarksculpt") return { ok: true, url: target.url, started: false, status: snarksculptStatus().installed?"ready":"unavailable" };
    if (target.service === "external") return { ok: true, url: target.url, started: false, status: "external" };
    if (target.service === "stable_diffusion") {
      if (!local(request)) return reply.code(403).send({ ok: false, error: "Local workshop client required" });
      try {
        const before = await readStableDiffusionStatus();
        if (!before.online) {
          await readLocalRuntimeSnapshot(); // Register the existing runtime before reserving its resources.
          await withLocalRuntimeLease("stable_diffusion", undefined, async () => {
            await startLocalRuntime("stable_diffusion");
            await ensureStableDiffusionOnline();
          });
        }
        return { ok: true, url: target.url, started: !before.online, status: "ready" };
      } catch (error) {
        return reply.code(503).send({ ok: false, error: errorMessage(error) });
      }
    }
    if (target.service === "cozyclay") {
      if (!local(request)) return reply.code(403).send({ ok: false, error: "Local workshop client required" });
      try {
        const before = await readCozyClayStatus();
        const state = await startCozyClay();
        return { ok: true, url: cozyClayUrl(), started: !before.running, status: state.status };
      } catch (error) {
        return reply.code(503).send({ ok: false, error: errorMessage(error) });
      }
    }
    if (target.service === "autonomous" && isAutonomousAppId(target.id)) {
      if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
      try {
        const before = await readAutonomousAppStatus(target.id);
        const state = await startAutonomousApp(target.id);
        return { ok: true, url: target.url, started: !before.running, status: state.state };
      } catch (error) {
        return reply.code(503).send({ ok: false, error: errorMessage(error), ...await readAutonomousAppStatus(target.id) });
      }
    }
    if (target.service === "imaginarium") {
      if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
      try {
        const before = await readImaginariumStatus();
        if (before.status === "error") return reply.code(409).send({ ok: false, error: before.error });
        if (before.status === "stopped") await startImaginarium();
        if (before.status !== "ready") await waitFor(async () => (await readImaginariumStatus()).status === "ready", 45_000, "Snark’s Imaginarium не запустился за 45 с — см. data/server.log в его папке или запустите start-imaginarium.cmd, чтобы увидеть вывод");
        return { ok: true, url: target.url, started: before.status !== "ready", status: "ready" };
      } catch (error) {
        return reply.code(503).send({ ok: false, error: errorMessage(error), ...await readImaginariumStatus() });
      }
    }
    if (target.service === "yue2_studio") {
      if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
      try {
        const state = await openYue2Studio();
        return { ok: true, url: target.url, started: state.started, status: state.status, desktop: true };
      } catch (error) {
        return reply.code(503).send({ ok: false, error: errorMessage(error) });
      }
    }
    if (target.service === "yue2") {
      try {
        const before = await readYue2Status();
        const state = await startYue2();
        return { ok: true, url: target.url, started: before.status === "stopped", status: state.status };
      } catch (error) {
        return reply.code(503).send({ ok: false, error: errorMessage(error) });
      }
    }
    const open = await isPortListening(target.port);
    if (!open) startSystemApp(target);
    return { ok: true, url: target.url, started: !open };
  });

  app.get("/api/system/apps/cozyclay/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local workshop client required" });
    return { ok: true, ...await cozyClay.read() };
  });
  app.post<{ Body: { confirmExternalStop?: boolean } }>("/api/system/apps/cozyclay/stop", statusAfterAppAction, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local workshop client required" });
    try { return { ok: true, ...await stopCozyClay(request.body?.confirmExternalStop === true) }; }
    catch (error) { return reply.code(409).send({ ok: false, error: errorMessage(error) }); }
  });
  app.get("/api/system/apps/beamish/status", async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
    return { ok: true, url: `http://127.0.0.1:${imaginariumPort}`, ...await beamish.read() };
  });

  app.post("/api/system/apps/beamish/stop", statusAfterAppAction, async (request, reply) => {
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
    try {
      const before = await readImaginariumStatus();
      if (!before.running) return { ok: true, ...before };
      if (before.status === "error") return reply.code(409).send({ ok: false, error: before.error, ...before });
      // Imaginarium stops itself: its tasks are cancelled first, then the process exits.
      const response = await fetch(`http://127.0.0.1:${imaginariumPort}/api/system/shutdown`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error(`Snark’s Imaginarium не принял остановку: HTTP ${response.status}`);
      await waitFor(async () => !(await isPortListening(imaginariumPort)), 15_000, "Snark’s Imaginarium не остановился за 15 с");
      imaginariumStartedAt = 0;
      return { ok: true, ...await readImaginariumStatus() };
    } catch (error) {
      return reply.code(503).send({ ok: false, error: errorMessage(error), ...await readImaginariumStatus() });
    }
  });

  app.get<{ Params: { appId: string } }>("/api/system/apps/:appId/status", async (request, reply) => {
    if (!isAutonomousAppId(request.params.appId)) return reply.code(404).send({ ok: false, error: "Unknown autonomous application." });
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
    return { ok: true, ...await readAutonomousStatus(request.params.appId) };
  });

  app.post<{ Params: { appId: string } }>("/api/system/apps/:appId/start", statusAfterAppAction, async (request, reply) => {
    if (!isAutonomousAppId(request.params.appId)) return reply.code(404).send({ ok: false, error: "Unknown autonomous application." });
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
    try { return { ok: true, ...await startAutonomousApp(request.params.appId) }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error), ...await readAutonomousAppStatus(request.params.appId) }); }
  });

  app.post<{ Params: { appId: string } }>("/api/system/apps/:appId/stop", statusAfterAppAction, async (request, reply) => {
    if (!isAutonomousAppId(request.params.appId)) return reply.code(404).send({ ok: false, error: "Unknown autonomous application." });
    if (!local(request)) return reply.code(403).send({ ok: false, error: "Local launcher client required" });
    try { return { ok: true, ...await stopAutonomousApp(request.params.appId) }; }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error), ...await readAutonomousAppStatus(request.params.appId) }); }
  });

  app.post("/api/system/apps/yue2/stop", statusAfterAppAction, async (_request, reply) => {
    try { return await stopYue2(); }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });

  app.post("/api/system/apps/yue2/outputs", async (_request, reply) => {
    try { return await openYue2Outputs(); }
    catch (error) { return reply.code(503).send({ ok: false, error: errorMessage(error) }); }
  });
}

/* On-demand dev servers: windowless, with their console output in a terminal log. */
const devServers: Record<string, { id: string; label: string; log: string }> = {
  "@snarkroute/studio": { id: "studio", label: "Boojum Studio", log: "studio-dev" },
  "@snarkroute/snarkroute": { id: "living-canvas", label: "Живой холст", log: "living-canvas-dev" },
  "@snarkroute/brandeshmyg": { id: "brandeshmyg", label: "Брандешмыг", log: "brandeshmyg-dev" },
  "@snarkroute/launcher": { id: "launcher-ui", label: "Мастерская (интерфейс)", log: "launcher-ui" }
};

function startPnpmDevServer(packageName: string, env: NodeJS.ProcessEnv) {
  const server = devServers[packageName] ?? { id: packageName, label: packageName, log: packageName.replace(/[^a-z0-9]+/gi, "-") };
  // corepack -> pnpm -> vite would each open a terminal window under a detached spawn.
  void launchBackgroundService({
    label: server.label, command: "corepack", args: ["pnpm", "--filter", packageName, "dev"], cwd: repoRoot, logPath: managedLogPath(server.log), env
  }).catch(error => console.warn(`${server.label}: ${errorMessage(error)}`));
}

function registerSystemLogProviders() {
  const managed = (id: string, title: string, log: string): ServiceLogSourceDef => ({ id, title, path: managedLogPath(log), owner: "managed" });
  registerServiceLogProvider({ id: "snarkroute", label: "SnarkRoute", order: 0, sources: () => {
    // The Mixar watchdog (Jabberwock Mixar Local) restarts SnarkRoute on its own and keeps that output itself.
    const mixarHome = localServiceHome("mixar_local");
    const mixarLog = mixarHome ? join(mixarHome, "snarkroute-autostart.log") : undefined;
    return [
      managed("server", "Сервер API (Мастерская)", "snarkroute-server"),
      ...(mixarLog && existsSync(mixarLog) ? [{ id: "mixar-autostart", title: "Автозапуск Mixar watchdog", path: mixarLog, owner: "own-file" as const }] : [])
    ];
  } });
  registerServiceLogProvider({ id: "publisher", label: "Publisher", order: 1, sources: () => [managed("server", "Project Publisher", "project-publisher")] });
  registerServiceLogProvider({ id: "cozyclay", label: "CozyClay", order: 3, sources: () => [
    { id: "managed", title: "Запуск из Мастерской", owner: "managed", path: cozyClayManagedLog() },
    { id: "manual", title: "Ручной запуск", owner: "own-file", path: cozyClayManualLog() }
  ] });
  registerServiceLogProvider({ id: "beamish", label: "Beamish", order: 2, sources: () => [
    { id: "server", title: "server.log", path: join(imaginariumDir(), "data", "server.log"), owner: "own-file" },
    managed("launch", "npm start", "imaginarium-launch")
  ] });
  for (const server of Object.values(devServers)) {
    registerServiceLogProvider({ id: server.id, label: server.label, order: 80, onlyWhenPresent: true, sources: () => [managed("dev", "dev-сервер", server.log)] });
  }
  // Persona Bridge started at Windows logon by "Persona Bridge.vbs" (Startup folder) keeps this log itself.
  const personaStartupLog = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "PersonaBridge", "startup.log") : undefined;
  registerServiceLogProvider({ id: "persona-bridge", label: "Persona Bridge", order: 85, onlyWhenPresent: true, sources: () =>
    personaStartupLog ? [{ id: "startup", title: "Автозапуск Windows", path: personaStartupLog, owner: "own-file" }] : [] });
}

function startSystemApp(target: SystemAppDefinition) {
  if (!target.packageName) throw new Error("Application has no package launcher.");
  startPnpmDevServer(target.packageName, {
    ...process.env,
    ...(target.packageName === "@snarkroute/studio" ? { STUDIO_PORT: String(target.port) } : {}),
    ...(target.packageName === "@snarkroute/snarkroute" ? { SNARKROUTE_PORT: String(target.port) } : {}),
    ...(target.packageName === "@snarkroute/brandeshmyg" ? { BRANDESHMYG_PORT: String(target.port) } : {}),
    ...(target.packageName === "@snarkroute/launcher" ? { LAUNCHER_PORT: String(target.port) } : {}),
    VITE_API_BASE_URL: process.env.VITE_API_BASE_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 4317}`
  });
}

/* Snark’s Imaginarium (Beamish): a separate project next to SnarkRoute, started by the Мастерская on demand. */

let imaginariumStartedAt = 0;

function imaginariumDir() {
  return process.env.IMAGINARIUM_DIR ?? join(repoRoot, "..", "snarks-imaginarium");
}

async function imaginariumHealthy(): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${imaginariumPort}/api/health`, { signal: AbortSignal.timeout(1500) });
    const body = await response.json() as { ok?: boolean; service?: string };
    return response.ok && body.ok === true && body.service === "snarks-imaginarium";
  } catch {
    return false;
  }
}

export async function readImaginariumStatus(): Promise<{ status: "stopped" | "starting" | "ready" | "error"; running: boolean; error?: string }> {
  const starting = imaginariumStartedAt > 0 && Date.now() - imaginariumStartedAt < 45_000;
  if (!await isPortListening(imaginariumPort)) return { status: starting ? "starting" : "stopped", running: false };
  if (await imaginariumHealthy()) { imaginariumStartedAt = 0; return { status: "ready", running: true }; }
  return starting ? { status: "starting", running: true } : { status: "error", running: true, error: `Порт ${imaginariumPort} занят другим процессом, не Snark’s Imaginarium` };
}

async function startImaginarium() {
  const dir = imaginariumDir();
  if (!existsSync(join(dir, "package.json"))) throw new Error(`Snark’s Imaginarium не найден: ${dir}`);
  // Imaginarium writes its own data/server.log; npm's output goes to the launch log, without a window.
  // SnarkRoute's own secrets and ports are not Imaginarium's business.
  const { SNARKROUTE_LAUNCHER_TOKEN: _token, API_PORT: _apiPort, ...env } = process.env;
  imaginariumStartedAt = Date.now();
  try {
    await launchBackgroundService({
      label: "Snark’s Imaginarium", command: "npm", args: ["start"], cwd: dir, logPath: managedLogPath("imaginarium-launch"),
      env: { ...env, IMAGINARIUM_PORT: String(imaginariumPort) }
    });
  } catch (error) {
    imaginariumStartedAt = 0;
    throw error;
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, message: string) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(message);
}

function startBoojumStudio(studioPort: string) {
  startPnpmDevServer("@snarkroute/studio", {
    ...process.env,
    STUDIO_PORT: studioPort,
    VITE_API_BASE_URL: process.env.VITE_API_BASE_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 4317}`
  });
}

function startBrandeshmyg(brandeshmygPort: string) {
  startPnpmDevServer("@snarkroute/brandeshmyg", {
    ...process.env,
    BRANDESHMYG_PORT: brandeshmygPort,
    VITE_API_BASE_URL: process.env.VITE_API_BASE_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 4317}`
  });
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.setTimeout(700, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function scheduleLocalShutdown(ports: { studioPort?: string; snarkroutePort?: string } = {}) {
  if (process.env.SNARKROUTE_SHUTDOWN_DRY_RUN === "1") return;
  const scriptPath = join(repoRoot, "stop-snarkroute.ps1");
  setTimeout(() => {
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath], {
      cwd: repoRoot,
      detached: true,
      env: {
        ...process.env,
        ...(ports.studioPort ? { STUDIO_PORT: ports.studioPort } : {}),
        ...(ports.snarkroutePort ? { SNARKROUTE_PORT: ports.snarkroutePort } : {})
      },
      stdio: "ignore",
      windowsHide: true
    });
    child.unref();
  }, 200);
}

function stringPort(value: number | string | undefined): string | undefined {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? String(port) : undefined;
}
