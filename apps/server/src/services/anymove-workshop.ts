import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, lstat, realpath, readFile, readdir, writeFile, copyFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { currentOpsContext } from "../agent-ops/context";
import { telaStatus, TELA_MODEL, TELA_PROVIDER } from "../providers/tela-local";
import { modelGatewayJobService } from "../model-gateway-jobs/service";

const run = promisify(execFile);
const home = "Y:/Приложения/AnyMove";
const python = join(home, ".venv", "Scripts", "python.exe");
const blender = "C:/Program Files/Blender Foundation/Blender 5.2/blender.exe";
const workspace = join(home, "workspace");
const assetsDir = join(home, "assets");
const examplesDir = join(home, "examples");
const ffmpeg = process.env.ANYMOVE_FFMPEG_PATH || "ffmpeg";
const validCreature = /^[a-z][a-z0-9_-]{0,31}$/;
const validJob = /^(?:solve|capture|train)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const anymoveArtifactNames = ["motion.json", "joints.json", "animation.glb", "overlay.mp4", "metrics.json", "ref.png"] as const;
type ArtifactName = typeof anymoveArtifactNames[number];
let busy = false;

export function validateCreatureId(id: string) { if (typeof id !== "string" || !validCreature.test(id)) throw new Error("Invalid creature id"); return id; }
export function validateAnymoveJob(job: string) { if (typeof job !== "string" || !validJob.test(job)) throw new Error("Invalid job id"); return job; }

async function checked(path: string, dir: boolean) {
  const stat = await lstat(path);
  if ((dir ? !stat.isDirectory() : !stat.isFile()) || resolve(await realpath(path)).toLowerCase() !== resolve(path).toLowerCase()) throw new Error("Invalid or redirected workspace path");
  return stat;
}

function depsReady() {
  const sp = join(home, ".venv", "Lib", "site-packages");
  return existsSync(join(sp, "torch", "__init__.py")) && existsSync(join(sp, "numpy", "__init__.py"));
}

async function creatureInfo(id: string) {
  const dir = join(assetsDir, id);
  const rigInfoPath = join(dir, "rigged", "rig_info.json");
  const riggedBlendPath = join(dir, "rigged", "rigged.blend");
  const examples = existsSync(examplesDir) ? (await readdir(examplesDir)).filter(name => name.startsWith(id + "_") && existsSync(join(examplesDir, name, "det.npz"))).map(name => ({ id: name, detPath: join(examplesDir, name, "det.npz") })) : [];
  return {
    id,
    meshPresent: existsSync(join(dir, "model.glb")),
    prepped: existsSync(join(dir, "prep", "static.blend")),
    rigged: existsSync(riggedBlendPath),
    rigInfo: existsSync(rigInfoPath),
    readerTrained: existsSync(join(home, "runs", id, "reader.pt")),
    referenceReady: existsSync(join(home, "runs", id, "ref", "ref.png")),
    datasetReady: existsSync(join(home, "runs", id, "dataset")),
    results: existsSync(join(home, "runs", id, "results")) ? (await readdir(join(home, "runs", id, "results"))).filter(name => name.endsWith(".json")) : [],
    examples,
    rigInfoPath, riggedBlendPath
  };
}

export async function anymoveStatus() {
  const installed = [python, blender].every(existsSync);
  const ready = depsReady();
  const tela = await telaStatus();
  const creatures = existsSync(assetsDir) ? await Promise.all((await readdir(assetsDir, { withFileTypes: true })).filter(e => e.isDirectory() && existsSync(join(assetsDir, e.name, "creature.json"))).map(e => creatureInfo(e.name))) : [];
  return {
    installed, pythonDepsReady: ready, busy, workspace,
    device: "cpu",
    creatures: creatures.map(({ rigInfoPath, riggedBlendPath, ...rest }) => rest),
    video: { available: tela.available, reason: tela.reason ?? "Локальная Tela через Model Gateway; запуск после допуска GPU/RAM.", models: [{ id: TELA_MODEL, name: "Tela · H3 FL2VA INT4", available: tela.available, version: tela.version }] },
    readerTraining: { available: installed && ready, reason: installed && ready ? "Requires an explicit GPU lease/admission; no fallback bypass." : "Python/torch is not ready." },
    capture: { available: installed && ready, reason: installed && ready ? "Capture requires an existing trained reader and an absolute video path under AnyMove." : "Python/torch is not ready." }
  };
}

async function acquireCpu(purpose: string, ramMiB: number) {
  const { agentOpsInstance } = await import("../agent-ops");
  const ops = await agentOpsInstance();
  if (!ops) throw new Error("Resource dispatcher unavailable; refusing CPU work");
  const context = currentOpsContext();
  const decision = await ops.dispatcher.acquire({ holder: "anymove:" + randomUUID(), agentId: context.agentId, origin: context.origin, purpose, class: "light", cpuSlots: 2, ramMiB, vramMiB: 0, ttlMs: 180000 });
  if (!decision.granted) throw new Error(decision.reason);
  return () => { ops.dispatcher.release(decision.lease.id); };
}

async function acquireGpu(purpose: string, ramMiB: number) {
  const { agentOpsInstance } = await import("../agent-ops");
  const ops = await agentOpsInstance();
  if (!ops) throw new Error("Resource dispatcher unavailable; refusing GPU work");
  const context = currentOpsContext();
  const decision = await ops.dispatcher.acquire({ holder: "anymove:" + randomUUID(), agentId: context.agentId, origin: context.origin, purpose, class: "light", cpuSlots: 4, ramMiB, vramMiB: 4096, ttlMs: 30 * 60 * 1000 });
  if (!decision.granted) throw new Error("GPU admission refused: " + decision.reason);
  if (decision.lease.vramMiB < 1) { ops.dispatcher.release(decision.lease.id); throw new Error("GPU admission returned no VRAM lease"); }
  return { release: () => ops.dispatcher.release(decision.lease.id), device: "cuda" as const };
}

function absoluteInput(path: string, suffixes: string[]) {
  const resolved = resolve(path);
  if (!resolved.toLowerCase().startsWith(resolve(home).toLowerCase() + "\\")) throw new Error("Input must be an absolute path inside AnyMove");
  if (!suffixes.some(s => resolved.toLowerCase().endsWith(s))) throw new Error("Unsupported AnyMove input");
  if (!existsSync(resolved)) throw new Error("Input does not exist: " + resolved);
  return resolved;
}

async function detectWithCodecFallback(video: string, model: string, ref: string, out: string, overlay: string, dir: string, creature: string) {
  const env = { ...process.env, MOCAP_CREATURE: join(assetsDir, creature), ANYMOVE_BATCH: "1", ANYMOVE_DEVICE: "cpu", CUDA_VISIBLE_DEVICES: "-1", ANYMOVE_BACKBONE_CONFIG: join(home, "cache", "dinov2-config"), TORCHINDUCTOR_CACHE_DIR: join(home, "cache", "torchinductor"), PYTHONUTF8: "1" };
  const args = ["-m", "mocap.detect", video, model, ref, out, overlay];
  try {
    await run(python, args, { cwd: home, env, timeout: 30 * 60 * 1000, windowsHide: true });
    return { video, codecFallback: false as const };
  } catch (nativeError) {
    const normalized = join(dir, "input-ffmpeg.avi");
    await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", video, "-map", "0:v:0", "-an", "-c:v", "mjpeg", "-q:v", "3", normalized], { cwd: home, timeout: 10 * 60 * 1000, windowsHide: true });
    await checked(normalized, false);
    try {
      await run(python, ["-m", "mocap.detect", normalized, model, ref, out, overlay], { cwd: home, env, timeout: 30 * 60 * 1000, windowsHide: true });
      return { video: normalized, codecFallback: true as const, nativeError: nativeError instanceof Error ? nativeError.message : String(nativeError) };
    } catch (fallbackError) {
      throw new Error(`mocap.detect failed for native input and FFmpeg fallback: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
    }
  }
}

export async function anymovePrepareReference(input: { creature: string }) {
  const creature = validateCreatureId(input.creature); const info = await creatureInfo(creature);
  if (!info.rigged) throw new Error("Build the rig before rendering a reference");
  const out = join(home, "runs", creature, "ref"); await mkdir(out, { recursive: true });
  await run(blender, ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", join(home, "blender", "render_ref.py"), "--", info.riggedBlendPath, out, "64"], { cwd: home, timeout: 180000, windowsHide: true });
  const ref = join(out, "ref.png"); await checked(ref, false); return { creature, ref };
}

export async function anymoveCapture(input: { creature: string; video: string; reference?: string }) {
  const creature = validateCreatureId(input.creature); const info = await creatureInfo(creature);
  const video = absoluteInput(input.video, [".mp4", ".mov", ".webm", ".avi", ".mkv"]); const model = join(home, "runs", creature, "reader.pt");
  if (!existsSync(model)) throw new Error("Trained reader is missing; run dataset/train first");
  const ref = input.reference ? absoluteInput(input.reference, [".png", ".jpg", ".jpeg"]) : join(home, "runs", creature, "ref", "ref.png");
  await checked(ref, false); if (busy) throw new Error("AnyMove is busy"); busy = true; let release: (() => void) | undefined;
  try { release = (await acquireCpu("AnyMove capture (mocap.detect)", 4096)); const job = "capture-" + randomUUID(); const dir = join(workspace, job); await mkdir(dir, { recursive: true });
    const out = join(dir, "det.npz"), overlay = join(dir, "overlay.mp4");
    const decoded = await detectWithCodecFallback(video, model, ref, out, overlay, dir, creature);
    await checked(out, false); const npz = await run(python, ["-c", "import json,numpy as n,sys; x=n.load(sys.argv[1]); print(json.dumps({'frames':int(x['front_uv'].shape[0]),'joints':int(x['front_uv'].shape[1]),'confidence':float((x['front_conf'].mean()+x['side_conf'].mean())/2)}))", out], { cwd: home, env: { ...process.env, PYTHONUTF8: "1" }, windowsHide: true });
    const metrics = JSON.parse(npz.stdout.trim()); await writeFile(join(dir, "metrics.json"), JSON.stringify({ stage: "capture", inputVideo: video, decodedVideo: decoded.video, codecFallback: decoded.codecFallback, ...metrics }, null, 2)); return { job, creature, ...metrics, overlay, inputVideo: video, decodedVideo: decoded.video, codecFallback: decoded.codecFallback };
  } finally { release?.(); busy = false; }
}

export async function anymoveTrain(input: { creature: string; samples?: number; epochs?: number; batch?: number }) {
  const creature = validateCreatureId(input.creature); const info = await creatureInfo(creature); if (!info.rigged) throw new Error("Build the rig first");
  if (busy) throw new Error("AnyMove is busy"); busy = true; let lease: { release: () => void; device: "cuda" } | undefined;
  try { lease = await acquireGpu("AnyMove dataset + reader training", 12288); const runDir = join(home, "runs", creature), dataset = join(runDir, "dataset"); await mkdir(dataset, { recursive: true });
    const count = Math.max(8, Math.min(2048, Math.trunc(input.samples ?? 64))), batch = Math.max(1, Math.min(8, Math.trunc(input.batch ?? 4))), epochs = Math.max(1, Math.min(50, Math.trunc(input.epochs ?? 2)));
    await run(blender, ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", join(home, "blender", "render_dataset.py"), "--", info.riggedBlendPath, info.rigInfoPath, dataset, "0", String(count), "17", "0.6"], { cwd: home, timeout: 60 * 60 * 1000, windowsHide: true });
    const reader = join(runDir, "reader.pt"); await run(python, ["-m", "mocap.train", dataset, info.rigInfoPath, reader, String(epochs), String(batch)], { cwd: home, env: { ...process.env, ANYMOVE_DEVICE: lease.device, ANYMOVE_BATCH: String(batch), ANYMOVE_WORKERS: "0", TORCHINDUCTOR_CACHE_DIR: join(home, "cache", "torchinductor"), PYTHONUTF8: "1" }, timeout: 60 * 60 * 1000, windowsHide: true });
    await checked(reader, false); return { creature, dataset, reader, samples: count, epochs, batch, device: lease.device };
  } finally { lease?.release(); busy = false; }
}

/** Fit the rig to joints already read from a video (an existing det.npz): CPU only, no network, no GPU. */
export async function anymoveSolve(input: { creature: string; example?: string; captureJob?: string }) {
  const creature = validateCreatureId(input.creature);
  const status = await anymoveStatus();
  if (!status.installed) throw new Error("AnyMove is not installed");
  if (!status.pythonDepsReady) throw new Error("AnyMove Python dependencies are not installed yet");
  const info = await creatureInfo(creature);
  if (!info.rigInfo) throw new Error("Creature has no rig_info.json yet; run anymove_build_rig first");
  const detPath = input.captureJob ? join(workspace, validateAnymoveJob(input.captureJob), "det.npz") : info.examples.find(e => e.id === input.example)?.detPath;
  if (!detPath || !existsSync(detPath)) throw new Error("Unknown example clip or capture job");
  if (busy) throw new Error("AnyMove is busy");
  busy = true;
  let release: (() => void) | undefined;
  try {
    release = await acquireCpu("AnyMove solve (CPU torch fit)", 3072);
    await mkdir(workspace, { recursive: true });
    await checked(workspace, true);
    const job = "solve-" + randomUUID();
    const dir = join(workspace, job);
    await mkdir(dir);
    const motionPath = join(dir, "motion.json");
    await run(python, ["-m", "mocap.solve", detPath, info.rigInfoPath, motionPath], { cwd: home, env: { ...process.env, MOCAP_CREATURE: join(assetsDir, creature), PYTHONUTF8: "1", ANYMOVE_DEVICE: "cpu", CUDA_VISIBLE_DEVICES: "-1", TORCHINDUCTOR_CACHE_DIR: join(home, "cache", "torchinductor") }, timeout: 600000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    await checked(motionPath, false);
    const motion = JSON.parse(await readFile(motionPath, "utf8"));
    return { job, creature, example: input.example, captureJob: input.captureJob, frames: Array.isArray(motion.euler) ? motion.euler.length : 0, bones: Array.isArray(motion.bones) ? motion.bones.length : 0, sync: motion.sync ?? null };
  } finally { release?.(); busy = false; }
}

/** Keyframe a rigged creature from a solved motion and export an editable GLB. Needs rigged.blend (anymove_build_rig). */
export async function anymoveApply(input: { creature: string; job: string }) {
  const creature = validateCreatureId(input.creature);
  const job = validateAnymoveJob(input.job);
  const info = await creatureInfo(creature);
  if (!info.rigged) throw new Error("Creature is not rigged yet (missing rigged.blend); run anymove_build_rig first");
  const motionPath = join(workspace, job, "motion.json");
  await checked(join(workspace, job), true);
  await checked(motionPath, false);
  if (busy) throw new Error("AnyMove is busy");
  busy = true;
  let release: (() => void) | undefined;
  try {
    release = await acquireCpu("AnyMove apply (Blender keyframe + GLB export)", 2048);
    const outDir = join(workspace, job, "apply");
    await mkdir(outDir, { recursive: true });
    await run(blender, ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", join(home, "blender", "apply_motion.py"), "--", info.riggedBlendPath, info.rigInfoPath, motionPath, outDir, "--glb"], { cwd: home, timeout: 180000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    const glbPath = join(outDir, "animation.glb");
    await checked(glbPath, false);
    const jointsPath = join(outDir, "joints.json");
    const joints = existsSync(jointsPath) ? JSON.parse(await readFile(jointsPath, "utf8")) : null;
    return { job, creature, glb: glbPath, frames: Array.isArray(joints?.joints) ? joints.joints.length : null };
  } finally { release?.(); busy = false; }
}

/** Build a rigged.blend from an existing assets/<creature>/model.glb and rig.json. CPU, no network, no GPU. */
export async function anymoveBuildRig(input: { creature: string }) {
  const creature = validateCreatureId(input.creature);
  const dir = join(assetsDir, creature);
  if (!existsSync(join(dir, "model.glb"))) throw new Error("assets/" + creature + "/model.glb is missing; fetch or provide the mesh first");
  if (!existsSync(join(dir, "rig.json"))) throw new Error("assets/" + creature + "/rig.json is missing");
  const config = JSON.parse(await readFile(join(dir, "creature.json"), "utf8"));
  const prep = config.prep ?? {};
  const lengthM = Number(prep.length_m ?? 1), rotzDeg = Number(prep.rotz_deg ?? 0), axis = typeof prep.axis === "string" ? prep.axis : "y";
  if (!Number.isFinite(lengthM) || lengthM <= 0) throw new Error("Invalid creature.json prep.length_m");
  if (!["x", "y", "z"].includes(axis)) throw new Error("Invalid creature.json prep.axis");
  if (busy) throw new Error("AnyMove is busy");
  busy = true;
  let release: (() => void) | undefined;
  try {
    release = await acquireCpu("AnyMove build rig (Blender import + armature)", 1536);
    const prepDir = join(dir, "prep"), riggedDir = join(dir, "rigged");
    await run(blender, ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", join(home, "blender", "prep_mesh.py"), "--", join(dir, "model.glb"), String(lengthM), prepDir, String(rotzDeg), axis], { cwd: home, timeout: 120000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    await checked(join(prepDir, "static.blend"), false);
    await run(blender, ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", join(home, "blender", "build_rig.py"), "--", join(prepDir, "static.blend"), join(dir, "rig.json"), riggedDir], { cwd: home, timeout: 120000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    await checked(join(riggedDir, "rigged.blend"), false);
    await checked(join(riggedDir, "rig_info.json"), false);
    return { creature, static: join(prepDir, "static.blend"), rigged: join(riggedDir, "rigged.blend"), rigInfo: join(riggedDir, "rig_info.json") };
  } finally { release?.(); busy = false; }
}

export async function anymoveArtifact(job: string, file: ArtifactName) {
  const jobId = validateAnymoveJob(job);
  if (!anymoveArtifactNames.includes(file)) throw new Error("Unsupported artifact");
  await checked(workspace, true);
  await checked(join(workspace, jobId), true);
  const path = file === "motion.json" || file === "metrics.json" || file === "overlay.mp4" ? join(workspace, jobId, file) : file === "ref.png" ? join(home, "runs", jobId, "ref", file) : join(workspace, jobId, "apply", file);
  const stat = await checked(path, false);
  if (stat.size > 128 * 1024 * 1024) throw new Error("Artifact exceeds 128 MiB");
  return readFile(path);
}


/** The existing generation-job service owns the video job and its cancellation/cost accounting. */
export async function anymoveGenerateVideo(input: { creature: string; action: string; model?: string; idempotencyKey: string }) {
  const creature = validateCreatureId(input.creature);
  const action = typeof input.action === "string" ? input.action.trim() : "";
  if (!action || action.length > 2000) throw new Error("Опиши движение (1–2000 символов)");
  if (input.model !== undefined && input.model !== TELA_MODEL) throw new Error("Неизвестный видеогенератор AnyMove");
  if (!/^[a-zA-Z0-9-]{16,80}$/.test(input.idempotencyKey)) throw new Error("Invalid generation key");
  const info = await creatureInfo(creature);
  if (!info.rigged || !info.readerTrained || !info.referenceReady) throw new Error("Сначала подготовь скелет, референс и обученный reader");
  const reference = join(home, "runs", creature, "ref", "ref.png");
  await checked(reference, false);
  const status = await telaStatus();
  if (!status.available) throw new Error(status.reason ?? "Tela недоступна");
  const generated = await run(python, [join(home, "tools", "make_prompt.py"), join(assetsDir, creature), action], { cwd: home, env: { ...process.env, PYTHONUTF8: "1" }, timeout: 15000, windowsHide: true });
  const prompt = generated.stdout.trim();
  if (!prompt) throw new Error("AnyMove prompt generator returned no text");
  const job = await modelGatewayJobService.create({
    capability: "video.generate", nodeType: "ai.video.generate", outputMediaType: "video",
    modelId: TELA_PROVIDER + ":" + TELA_MODEL, provider: TELA_PROVIDER, providerModelId: TELA_MODEL, prompt,
    inputs: [{ kind: "image", role: "firstFrame", assetId: "anymove-" + creature, path: reference }],
    parameters: { inferenceSteps: 12 }, routingPolicy: { allowPaid: false },
    idempotencyKey: "anymove-" + input.idempotencyKey, sourceContext: { anymoveCreature: creature, ...(currentOpsContext().origin === "agent" ? { client: "mcp" } : {}) }
  });
  return { job: job.id, status: job.status, prompt };
}

export async function anymoveVideoJob(id: string) {
  if (!/^gen_[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid video job");
  const job = await modelGatewayJobService.get(id);
  if (!job || job.request.provider !== TELA_PROVIDER || typeof job.request.sourceContext?.anymoveCreature !== "string") throw new Error("Unknown AnyMove video job");
  const creature = validateCreatureId(job.request.sourceContext.anymoveCreature);
  let video: string | undefined;
  if (job.status === "completed") {
    const source = job.outputs?.find(o => o.kind === "video")?.path ?? job.result?.path;
    if (!source) throw new Error("Generation completed without video");
    const dir = join(home, "runs", creature, "results");
    await mkdir(dir, { recursive: true }); await checked(dir, true);
    video = join(dir, id + ".mp4");
    if (!existsSync(video)) await copyFile(source, video);
    await checked(video, false);
  }
  return { job: id, creature, status: job.status, progress: job.progress, error: job.error, video };
}

export async function anymoveCancelVideo(id: string) {
  const job = await anymoveVideoJob(id);
  if (job.status !== "completed") await modelGatewayJobService.cancel(id);
  return anymoveVideoJob(id);
}
