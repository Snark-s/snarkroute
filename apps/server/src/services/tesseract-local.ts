import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import sharp from "sharp";
import { currentOpsContext } from "../agent-ops/context";
import type { CatalogStatus } from "../agent-ops/catalog";
import { repoRoot } from "../server-paths";
import { registerLocalCommandRuntime, registerLocalRuntimeController } from "./local-runtime-registry";
export type CliRunner = (args: string[], directory: string, signal?: AbortSignal) => Promise<{
    stdout: string;
    stderr: string;
    seconds: number;
}>;
export type ProjectRequest = {
    operation: "create" | "inspect" | "check" | "schema" | "checkout" | "apply" | "commit" | "import_asset";
    project: string;
    inputFile?: string;
    assetId?: string;
    expectedSha256?: string;
};
export type RenderRequest = {
    project: string;
    output: string;
    renderer?: "raster" | "path-tracer";
    samples?: number;
    time?: number;
    denoise?: boolean;
    fps?: number;
    resolution?: "720p" | "1080p" | "4k";
    maxBounces?: number;
    transmissionBounces?: number;
    indirectSpecularBlur?: number;
    durationMs?: number; startMs?: number;
};
type Dependencies = {
    root?: string;
    home?: string;
    runner?: CliRunner;
    guard?: (paths: string[], gpu: boolean) => Promise<void>;
    lease?: <T>(run: () => Promise<T>, profile?: string) => Promise<T>;
    locked?: <T>(paths: string[], run: () => Promise<T>) => Promise<T>;
};
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const MAX_JSON = 128 * 1024 * 1024;
const forbiddenKey = /^(layerTimeJsCode|jsCode|javascript|expression|script|code|plugin|plugins|pluginId)$/i;
/** Native keyframes and meshes only. Executable expressions/plugins are outside this pilot. */
export function assertDeclarativeDocument(value: unknown, depth = 0): void {
    if (depth > 100)
        throw new Error("Declarative document exceeds nesting limit");
    if (!value || typeof value !== "object")
        return;
    for (const [key, child] of Object.entries(value)) {
        if (forbiddenKey.test(key) || (key === "type" && typeof child === "string" && /expression|jscode|javascript|plugin/i.test(child)))
            throw new Error("Only declarative projects are supported; executable expressions/plugins are disabled");
        assertDeclarativeDocument(child, depth + 1);
    }
}
function inside(root: string, path: string) { const rel = relative(root, path); return rel === "" || (!rel.startsWith(`..`) && !isAbsolute(rel)); }
function assertSceneProject(value:any):void {
    assertDeclarativeDocument(value);
    const layers=value?.composition?.layers;
    if(!Array.isArray(layers)||layers.some((layer:any)=>layer.type!=="Scene3D"))throw new Error("This pilot accepts native Scene3D compositions only");
}
function assertSceneActions(value:unknown):void {
    if(!Array.isArray(value)||value.length>20000)throw new Error("Expected a Scene3D action array (max20000)");
    const allowed=/^(?:(?:create|add|set|update|remove|edit|move|duplicate|bind|apply|bake|generate|group|join|make|realize|resize|separate|ungroup)FxScene3D[A-Za-z]+|setFxAnimator|setFxAnimatorWithTargets|clearFxAnimator|editFxAnimatorKeyframes)$/;
    if(value.some(action=>!action||typeof action.type!=="string"||!allowed.test(action.type)))throw new Error("This pilot accepts Scene3D and keyframe actions only; use checkout/commit for other Scene3D properties");
}
/** Resolve symlinks/junctions, including the nearest existing parent of a new file. */
export async function canonicalWorkspacePath(root: string, path: string): Promise<string> {
    const base = await realpath(root);
    let ancestor = isAbsolute(path) ? resolve(path) : resolve(base,path);
    const suffix: string[] = [];
    while (!existsSync(ancestor)) {
        const parent = dirname(ancestor);
        if (parent === ancestor)
            throw new Error("Workspace path has no existing parent");
        suffix.unshift(relative(parent, ancestor));
        ancestor = parent;
    }
    const target = resolve(await realpath(ancestor), ...suffix);
    if (!inside(base, target))
        throw new Error("Path is outside the Tesseract workspace");
    return target;
}
async function agentOps() { const { agentOpsInstance } = await import("../agent-ops"); const instance = agentOpsInstance(); if (!instance)
    throw new Error("SnarkRoute dispatcher is not running"); return instance; }
async function guard(paths: string[], gpu: boolean) {
    const ops = await agentOps();
    const context = currentOpsContext();
    const policy = ops.registry.policyForAgent(context.agentId);
    if (policy.level < 1 || (gpu && !policy.canUseHeavyGpu))
        throw new Error("Agent policy does not permit this operation");
    const { workspaceAllowed } = await import("../agent-ops/agents");
    if (paths.some(path => !workspaceAllowed(path, policy.workspaceRoots)))
        throw new Error("Agent workspace policy denies this path");
}
async function locked<T>(paths: string[], run: () => Promise<T>): Promise<T> {
    const ops = await agentOps();
    const ctx = currentOpsContext();
    const holder = `tesseract:${randomUUID()}`;
    const decision = ops.locks.tryAcquire(paths.map(path => `file:${path}`), { taskId: holder, agentId: ctx.agentId, parentTaskId: ctx.taskId });
    if (!decision.ok)
        throw new Error(`Project busy: ${decision.conflicts.map(c => c.heldBy).join(", ")}`);
    try {
        return await run();
    }
    finally {
        ops.locks.releaseOwner(holder);
    }
}
async function lease<T>(run: () => Promise<T>, profile?: string): Promise<T> {
    await agentOps();
    const { withLocalRuntimeLease } = await import("../agent-ops");
    return withLocalRuntimeLease("tesseract", profile, run);
}
export class TesseractService {
    readonly root: string;
    readonly home: string;
    readonly binary: string;
    private runner: CliRunner;
    private guarded: NonNullable<Dependencies["guard"]>;
    private leased: NonNullable<Dependencies["lease"]>;
    private exclusive: NonNullable<Dependencies["locked"]>;
    private statusCache?: {
        at: number;
        value: Record<string, unknown>;
    };
    private running = 0;
    constructor(deps: Dependencies = {}) {
        this.root = resolve(deps.root ?? process.env.TESSERACT_WORKSPACE_ROOT ?? repoRoot);
        this.home = resolve(deps.home ?? process.env.TESSERACT_HOME ?? join(repoRoot, "apps/server/data/tesseract"));
        this.binary = join(this.home, "runtime/bin/tsrct.exe");
        this.runner = deps.runner ?? this.run.bind(this);
        this.guarded = deps.guard ?? guard;
        this.leased = deps.lease ?? lease;
        this.exclusive = deps.locked ?? locked;
    }
    async status(): Promise<Record<string, unknown>> {
        if (this.statusCache && Date.now() - this.statusCache.at < 60000)
            return { ...this.statusCache.value, running: this.running };
        let installed = false, version: string | undefined, sha256: string | undefined, error: string | undefined;
        try {
            const pin = JSON.parse(await readFile(join(this.home, "install.json"), "utf8"));
            sha256 = hash(await readFile(this.binary));
            if (sha256 !== pin.sha256)
                throw new Error("Tesseract binary hash differs from the installed pin");
            const result = await this.runner(["--version"], await this.operationDirectory());
            version = result.stdout.trim();
            installed = /\b0\.6\.0\b/.test(version);
            if (!installed)
                throw new Error("Expected verified Tesseract CLI 0.6.0");
        }
        catch (e) {
            error = e instanceof Error ? e.message : String(e);
        }
        const value = { installed, version, sha256, binary: this.binary, workspace: this.root, skills: {threeD:join(this.home,"skills/tesseract-3d/SKILL.md"),video:join(this.home,"skills/tesseract-video/SKILL.md")}, network: "offline by default; denoise:true downloads official OIDN weights", providerCost: 0, ...(error ? { error } : {}) };
        this.statusCache = { at: Date.now(), value };
        return { ...value, running: this.running };
    }
    async catalogStatus(): Promise<CatalogStatus> {
        const status = await this.status();
        let verified: CatalogStatus["verified"] = null;
        try {
            const proof = JSON.parse(await readFile(join(this.home, "verified.json"), "utf8"));
            if (status.installed === true && typeof status.sha256 === "string" && proof.binarySha256 === status.sha256 && hash(await readFile(proof.output)) === proof.outputSha256)
                verified = { at: proof.at, how: proof.how };
        }
        catch { /* Unavailable output is not verified evidence. */ }
        return { registered: true, discovered: status.installed === true, available: status.installed === true, verified, source: "Pinned local CLI probe; decoded output proof", checkedAt: new Date().toISOString(), detail: status.error as string | undefined };
    }
    private async path(path: string, extension?: string) { const target = await canonicalWorkspacePath(this.root, path); if (extension && extname(target).toLowerCase() !== extension)
        throw new Error(`Expected ${extension} file`); return target; }
    private async operationDirectory(project?: string) { const dir = join(project ? dirname(project) : this.home, ".tesseract-work", "snarkroute", randomUUID()); await mkdir(dir, { recursive: true }); return dir; }
    private async jsonFile(path: string) { const size = (await stat(path)).size; if (size > MAX_JSON)
        throw new Error("JSON exceeds 128MiB limit"); const value = JSON.parse(await readFile(path, "utf8")); assertDeclarativeDocument(value); return value; }
    async project(input: ProjectRequest, signal?: AbortSignal) {
        const project = await this.path(input.project, ".tsrct");
        const inputFile = input.inputFile ? await this.path(input.inputFile) : undefined;
        await this.guarded([project, ...(inputFile ? [inputFile] : [])], false);
        return this.exclusive([project], async () => {
            const exists = existsSync(project);
            const mutates = ["apply", "commit", "import_asset"].includes(input.operation);
            if (input.operation === "create" && exists)
                throw new Error("Project already exists");
            if (input.operation !== "create" && input.operation !== "schema" && !exists)
                throw new Error("Project is missing");
            if (mutates && (!input.expectedSha256 || hash(await readFile(project)) !== input.expectedSha256))
                throw new Error("Project revision changed; inspect before retrying");
            if (["apply", "commit"].includes(input.operation)) {
                if (!inputFile)
                    throw new Error("inputFile is required");
                const value=await this.jsonFile(inputFile);
                if(input.operation==="apply")assertSceneActions(value);else assertSceneProject(value);
            }
            if (input.operation === "import_asset") {
                if (!inputFile || !input.assetId || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.assetId))
                    throw new Error("Local asset file and safe assetId are required");
                if (![".png", ".jpg", ".jpeg", ".webp", ".hdr", ".exr", ".glb", ".ies", ".cube", ".s3dpc", ".wav", ".mp3"].includes(extname(inputFile).toLowerCase()))
                    throw new Error("Unsupported local asset type; export Blender scenes as self-contained GLB");
            }
            await mkdir(dirname(project), { recursive: true });
            const directory = await this.operationDirectory(project);
            const resultFile = join(directory, "result.json");
            let args = ["project", input.operation.replace("_", "-")];
            if (input.operation !== "schema")
                args.push("--project", project);
            if (input.operation === "checkout")
                args.push("--output", resultFile);
            if (input.operation === "apply")
                args.push("--actions", inputFile!);
            if (input.operation === "commit")
                args.push("--file", inputFile!);
            if (input.operation === "import_asset") {
                const ext = extname(inputFile!).toLowerCase();
                const kind = ext === ".glb" ? "model3d" : ext === ".ies" ? "ies" : ext === ".cube" ? "lut" : ext === ".s3dpc" ? "point-cache" : [".wav", ".mp3"].includes(ext) ? "audio" : "image";
                args.push("--file", inputFile!, "--asset-id", input.assetId!, "--kind", kind);
            }
            const result = await this.runner(args, directory, signal);
            if (input.operation !== "checkout")
                await writeFile(resultFile, result.stdout);
            const projectSha256 = existsSync(project) ? hash(await readFile(project)) : undefined;
            return { operation: input.operation, project, projectSha256, resultFile, seconds: result.seconds, warnings: result.stderr.slice(-3000), providerCost: 0 };
        });
    }
    async render(input: RenderRequest, signal?: AbortSignal) {
        const pathTracer = (input.renderer ?? "path-tracer") === "path-tracer";
        if (!pathTracer && (input.denoise === true || input.maxBounces !== undefined || input.transmissionBounces !== undefined || input.indirectSpecularBlur !== undefined))
            throw new Error("Denoising and bounce/blur controls require renderer=path-tracer");
        const project = await this.path(input.project, ".tsrct"), output = await this.path(input.output);
        if (![".png", ".mp4"].includes(extname(output).toLowerCase()))
            throw new Error("Output must be PNG or MP4");
        await this.guarded([project, output], true);
        return this.exclusive([project, output], async () => {
            if (existsSync(output))
                throw new Error("Output already exists; choose a new revision filename");
            const directory = await this.operationDirectory(project);
            const inspected = await this.runner(["project", "inspect", "--project", project], join(directory, "inspect"), signal);
            const doc = JSON.parse(inspected.stdout);
            assertSceneProject(doc);
            if (!Number.isInteger(doc.dimensions?.width) || !Number.isInteger(doc.dimensions?.height) || doc.dimensions.width <= 0 || doc.dimensions.height <= 0 || doc.dimensions.width * doc.dimensions.height > 3840 * 2160)
                throw new Error("Pilot render supports canvases up to 3840x2160 pixels");
            const video = extname(output).toLowerCase() === ".mp4", shortSide = { "720p": 720, "1080p": 1080, "4k": 2160 }[input.resolution ?? "1080p"];
            const scale = video ? shortSide / Math.min(doc.dimensions.width, doc.dimensions.height) : 1;
            const pixels = Math.ceil(doc.dimensions.width * scale) * Math.ceil(doc.dimensions.height * scale);
            if (pixels > 3840 * 2160)
                throw new Error("Pilot output exceeds 4K pixel budget");
            const profile = `${Math.round(doc.dimensions.width * scale)}x${Math.round(doc.dimensions.height * scale)}:${input.renderer ?? "path-tracer"}:${input.samples ?? 32}:${input.denoise === true ? "denoise" : "raw"}`;
            const check = await this.runner(["project", "check", "--project", project], join(directory, "check"), signal);
            if (JSON.parse(check.stdout).valid !== true)
                throw new Error("Native project check failed");
            const revision = hash(await readFile(project));
            await mkdir(dirname(output), { recursive: true });
            return this.leased(async () => {
                const isVideo = extname(output).toLowerCase() === ".mp4";
                const args = [isVideo ? "export" : "preview", "--project", project, "--output", output, "--renderer", input.renderer ?? "path-tracer", "--samples", String(input.samples ?? 32)];
                if (pathTracer) {
                    if (input.denoise !== true) args.push("--no-denoise");
                    args.push("--max-bounces", String(input.maxBounces ?? 24), "--transmission-bounces", String(input.transmissionBounces ?? 20), "--indirect-specular-blur", String(input.indirectSpecularBlur ?? 0));
                }
                if (isVideo)
                    args.push("--json", "--resolution", input.resolution ?? "1080p", "--fps", String(input.fps ?? 25));
                else
                    args.push("--time", String(input.time ?? 0));
                if (isVideo && input.startMs !== undefined) args.push("--start-ms", String(input.startMs));
                if (isVideo && input.durationMs !== undefined)
                    args.push("--duration-ms", String(input.durationMs));
                this.running += 1;
                try {
                    const result = await this.runner(args, join(directory, "render"), signal);
                    let media: Record<string, unknown>;
                    if (!isVideo) {
                        const metadata = await sharp(output).metadata();
                        await sharp(output).stats();
                        if (metadata.width !== doc.dimensions.width || metadata.height !== doc.dimensions.height)
                            throw new Error("Rendered PNG dimensions differ from project");
                        media = { width: metadata.width, height: metadata.height, format: metadata.format };
                    }
                    else {
                        const data = await probeVideo(output, signal);
                        if (data.width !== Math.round(doc.dimensions.width*scale/2)*2 || data.height !== Math.round(doc.dimensions.height*scale/2)*2 || !data.frames || Math.abs(Number(data.fps.split("/")[0])/Number(data.fps.split("/")[1])-(input.fps??25))>1e-6)
                            throw new Error("Exported video failed ffprobe checks");
                        media = data;
                    }
                    if (hash(await readFile(project)) !== revision)
                        throw new Error("Project changed during render");
                    const receipt = { project, projectSha256: revision, output, outputSha256: hash(await readFile(output)), media, seconds: result.seconds, renderer: input.renderer ?? "path-tracer", samples: input.samples ?? 32, denoise: input.denoise === true, warnings: result.stderr.slice(-4000), providerCost: 0, evidenceDirectory: directory };
                    await writeFile(join(directory, "render.json"), JSON.stringify(receipt, null, 2));
                    const status = await this.status();
                    await mkdir(this.home, { recursive: true });
                    await writeFile(join(this.home, "verified.json"), JSON.stringify({ at: new Date().toISOString(), binarySha256: status.sha256, output, outputSha256: receipt.outputSha256, how: isVideo ? "Native check + ffprobe video metadata" : "Native check + independent PNG decode and dimensions" }));
                    return receipt;
                }
                finally {
                    this.running -= 1;
                }
            }, profile);
        });
    }
    private async run(args: string[], directory: string, signal?: AbortSignal) {
        const pin = JSON.parse(await readFile(join(this.home, "install.json"), "utf8"));
        if (pin.version !== "0.6.0" || pin.sha256 !== hash(await readFile(this.binary)))
            throw new Error("Tesseract executable does not match installed pin");
        const profile = join(this.home, "profile"), temp = join(this.home, "tmp");
        await mkdir(join(profile, "Tesseract/telemetry"), { recursive: true });
        await mkdir(temp, { recursive: true });
        await writeFile(join(profile, "Tesseract/telemetry/settings.json"), JSON.stringify({ installation_id: null, disabled: true, retired: false, retired_versions: [] }));
        const env = { ...process.env, LOCALAPPDATA: profile, TEMP: temp, TMP: temp, TESSERACT_SKILL: "tesseract-3d" };
        return captureProcess(this.binary, args, { directory, env, signal, timeoutMs: args[0] === "export" ? 2 * 60 * 60000 : 30 * 60000 });
    }
}
export async function captureProcess(binary: string, args: string[], options: {
    directory: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
}) {
    if (options.signal?.aborted)
        throw new Error("Tesseract operation cancelled");
    const started = Date.now();
    await mkdir(options.directory, { recursive: true });
    await writeFile(join(options.directory, "request.json"), JSON.stringify({ binary, args, startedAt: new Date().toISOString() }));
    return new Promise<{
        stdout: string;
        stderr: string;
        seconds: number;
    }>((accept, reject) => {
        const child = spawn(binary, args, { cwd: options.directory, env: options.env, windowsHide: true, shell: false });
        let stdout = "", stderr = "", failure: string | undefined;
        let killed: Promise<unknown> | undefined;
        // This pilot only invokes the native CLI and its in-process FFmpeg backend.
        // Use our ChildProcess handle; never enumerate or terminate other processes.
        const stop = (reason: string) => { if (failure)
            return; failure = reason; if (child.exitCode === null && child.pid)
            killed = Promise.resolve(child.kill("SIGKILL")); };
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (s: string) => { if (failure)
            return; if (Buffer.byteLength(stdout) + Buffer.byteLength(s) > MAX_JSON)
            stop("CLI output exceeds 128MiB");
        else
            stdout += s; });
        child.stderr.on("data", (s: string) => { if (failure)
            return; if (stderr.length + s.length > 1024 * 1024)
            stop("CLI errors exceed 1MiB");
        else
            stderr += s; });
        const timer = setTimeout(() => stop("Tesseract operation timed out"), options.timeoutMs ?? 30000);
        const abort = () => stop("Tesseract operation cancelled");
        options.signal?.addEventListener("abort", abort, { once: true });
        child.once("error", error => { failure = error.message; });
        child.once("close", async (code) => {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", abort);
            await killed;
            try {
                await writeFile(join(options.directory, "stdout.log"), stdout);
                await writeFile(join(options.directory, "stderr.log"), stderr);
                if (failure || code !== 0)
                    reject(new Error(`${failure ?? `CLI exit ${code}`}: ${stderr.slice(-2000)}; logs ${options.directory}`));
                else
                    accept({ stdout, stderr, seconds: (Date.now() - started) / 1000 });
            }
            catch (error) {
                reject(error);
            }
        });
    });
}
async function probeVideo(file: string, signal?: AbortSignal) {
    const directory = join(dirname(file), ".tesseract-work", "ffprobe", randomUUID());
    await mkdir(directory, { recursive: true });
    const result = await captureProcess("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,nb_frames,r_frame_rate:format=duration", "-of", "json", file], { directory, signal });
    const data = JSON.parse(result.stdout), stream = data.streams?.[0];
    return { width: stream?.width, height: stream?.height, frames: Number(stream?.nb_frames), fps: stream?.r_frame_rate, duration: Number(data.format?.duration) };
}
export const tesseractService = new TesseractService();
export function registerTesseractRuntime() {
    registerLocalCommandRuntime({ id: "tesseract", label: "Tesseract CLI", demand: "heavy", recommendedFreeVramMiB: 7168, recommendedRamMiB: 2048 });
    registerLocalRuntimeController("tesseract", { status: async () => { const s = await tesseractService.status(); return { online: s.installed === true, state: s.installed !== true ? "error" : s.running ? "busy" : "ready", busy: Boolean(s.running), resourceClaim: s.running ? "active" : "none", detail: s.error as string | undefined }; } });
}
