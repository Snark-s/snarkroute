import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { TesseractService, assertDeclarativeDocument, canonicalWorkspacePath, captureProcess, type CliRunner } from "./tesseract-local";
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true }); });
async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "tesseract-test-"));
    dirs.push(root);
    const project = join(root, "scene.tsrct");
    await writeFile(project, "native-project");
    const runner = vi.fn<Parameters<CliRunner>, ReturnType<CliRunner>>(async (args) => ({ stdout: args.includes("inspect") ? JSON.stringify({ dimensions: { width: 320, height: 180 }, duration: 1, composition: { layers: [] } }) : '{"valid":true}', stderr: "", seconds: .01 }));
    const lease = vi.fn(async (run: () => Promise<unknown>) => run());
    const service = new TesseractService({ root, home: join(root, "runtime"), runner, lease: async <T>(run: () => Promise<T>) => await lease(run) as T, guard: async () => { }, locked: async (_paths, run) => run() });
    return { root, project, runner, lease, service };
}
describe("Tesseract local integration", () => {
    it("rejects a junction escaping the workspace", async () => {
        const f=await fixture(); const outside=await mkdtemp(join(tmpdir(),"tesseract-outside-"));dirs.push(outside);
        await symlink(outside,join(f.root,"escape"),"junction");
        await expect(canonicalWorkspacePath(f.root,join(f.root,"escape","scene.tsrct"))).rejects.toThrow(/workspace/i);
    });
    it("keeps new project paths inside the canonical workspace", async () => {
        const f = await fixture();
        await expect(canonicalWorkspacePath(f.root, join(f.root, "../outside.tsrct"))).rejects.toThrow(/workspace/i);
        expect(await canonicalWorkspacePath(f.root, join(f.root, "new", "scene.tsrct"))).toBe(join(f.root, "new", "scene.tsrct"));
    });
    it("rejects executable animators while allowing procedural keyframes", () => {
        expect(() => assertDeclarativeDocument({ animator: { type: "expression", layerTimeJsCode: "return 1" } })).toThrow(/declarative/i);
        expect(() => assertDeclarativeDocument({ animator: { type: "keyframes", keyframes: [{ value: 2 }] } })).not.toThrow();
    });
    it("prevents stale or repeated edits before invoking CLI", async () => {
        const f = await fixture();
        const file = join(f.root, "actions.json");
        await writeFile(file, '[]');
        await expect(f.service.project({ operation: "apply", project: f.project, inputFile: file, expectedSha256: "0".repeat(64) })).rejects.toThrow(/revision/i);
        expect(f.runner).not.toHaveBeenCalled();
    });
    it("persists inspect JSON and returns a revision for subsequent edits", async () => {
        const f = await fixture();
        const result = await f.service.project({ operation: "inspect", project: f.project });
        expect(result.projectSha256).toMatch(/^[a-f0-9]{64}$/);
        expect(JSON.parse(await readFile(result.resultFile, "utf8"))).toHaveProperty("dimensions.width", 320);
    });
    it("does not start GPU work when dispatcher denies admission", async () => {
        const f = await fixture();
        f.lease.mockImplementation(async () => { throw new Error("owner busy"); });
        await expect(f.service.render({ project: f.project, output: join(f.root, "image.png") })).rejects.toThrow("owner busy");
        expect(f.runner.mock.calls.some(([args]) => args[0] === "preview")).toBe(false);
    });
    it("uses an offline render by default, keeps the render inside a lease and rejects overwrite", async () => {
        const f = await fixture();
        const output = join(f.root, "image.png");
        f.runner.mockImplementation(async (args) => { if (args[0] === "preview")
            await sharp({ create: { width: 320, height: 180, channels: 4, background: "#234567" } }).png().toFile(output); return { stdout: args.includes("inspect") ? '{"dimensions":{"width":320,"height":180},"composition":{"layers":[]}}' : '{"valid":true}', stderr: "", seconds: .01 }; });
        const result = await f.service.render({ project: f.project, output });
        expect(f.lease).toHaveBeenCalledOnce();
        const args = f.runner.mock.calls.find(([args]) => args[0] === "preview")![0];
        expect(args).toContain("--no-denoise");
        expect(result.providerCost).toBe(0);
        await expect(f.service.render({ project: f.project, output })).rejects.toThrow(/exists/i);
    });
    it("rejects expression-containing native projects before render", async () => {
        const f = await fixture();
        f.runner.mockResolvedValue({ stdout: '{"layerTimeJsCode":"return 1"}', stderr: "", seconds: .01 });
        await expect(f.service.render({ project: f.project, output: join(f.root, "x.png") })).rejects.toThrow(/declarative/i);
        expect(f.lease).not.toHaveBeenCalled();
    });
    it("does not pass path-tracer-only flags to raster exports", async () => {
        const f=await fixture();
        f.runner.mockImplementation(async(args)=>{if(args[0]==="export")throw new Error("argv captured");return {stdout:args.includes("inspect")?'{"dimensions":{"width":320,"height":180},"composition":{"layers":[]}}':'{"valid":true}',stderr:"",seconds:.01};});
        await expect(f.service.render({project:f.project,output:join(f.root,"raster.mp4"),renderer:"raster"})).rejects.toThrow("argv captured");
        const args=f.runner.mock.calls.find(([args])=>args[0]==="export")![0];
        for(const flag of ["--no-denoise","--max-bounces","--transmission-bounces","--indirect-specular-blur"])expect(args).not.toContain(flag);
        expect(args).toContain("--fps");
    });
    it("passes metacharacters as inert argv without a shell", async () => {
        const f = await fixture();
        const literal = 'hello & echo injected; $(literal)';
        const result = await captureProcess(process.execPath, ["-e", "process.stdout.write(process.argv[1])", literal], { directory: join(f.root, "argv") });
        expect(result.stdout).toBe(literal);
    });
    it("cancels its owned process before resolving", async () => {
        const f = await fixture();
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 300);
        try {
            await expect(captureProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], { directory: join(f.root, "cancel"), signal: abort.signal })).rejects.toThrow(/cancelled/);
        }
        finally {
            clearTimeout(timer);
        }
    });
});
