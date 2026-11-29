import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { agentOpsInstance } from "../agent-ops";
import { AgentOpsError } from "../agent-ops/tasks";
import { resolveHttpIdentity } from "./agent-ops";
import { isLoopbackAddress, isLoopbackHost } from "./after-effects";

const DISTRO = "Ubuntu-24.04";
const WSL = process.platform === "win32"
  ? `${process.env.SystemRoot || "C:\\Windows"}\\System32\\wsl.exe`
  : "wsl.exe";
const CLIENT = "/home/serge/apps/Ember/consumer/ember_client.py";
const PYTHON = "/home/serge/apps/Ember/runtime-v0.10.5/venv/bin/python";
const REPORT = "/home/serge/apps/Ember/observer/REPORT.md";
const PUBLIC_CONFIRM = "I UNDERSTAND EMBER REQUESTS MAY BE PUBLIC";
type RunResult = { ok: boolean; stdout: string; stderr: string; timedOut: boolean };

export function validateEmberChat(data: unknown): { prompt: string; maxTokens: number; strong: boolean } {
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid payload");
  const v = data as Record<string, unknown>;
  if (Object.keys(v).some(key => !["prompt", "maxTokens", "strong", "confirm"].includes(key))) throw new Error("Unexpected request field");
  if (v.confirm !== PUBLIC_CONFIRM) throw new Error("Confirm external processing of the prompt");
  if (typeof v.prompt !== "string" || !v.prompt.trim() || v.prompt.length > 3000
      || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v.prompt)) throw new Error("Prompt must be 1–3000 characters");
  if (typeof v.maxTokens !== "number" || !Number.isInteger(v.maxTokens) || v.maxTokens < 1 || v.maxTokens > 512) throw new Error("maxTokens must be 1–512");
  if (typeof v.strong !== "boolean") throw new Error("Invalid model selector");
  return { prompt: v.prompt, maxTokens: v.maxTokens, strong: v.strong };
}
const operationConfirm: Record<string,string> = {
  init: "CREATE SEPARATE CONSUMER KEY",
  faucet: "CLAIM TESTNET FAUCET ONCE",
  fund: "TRANSFER 0.001 TESTNET SPARK",
};
export function validateEmberAction(action: string, data: unknown): string[] {
  const v = data as Record<string,unknown>;
  if (!Object.hasOwn(operationConfirm, action) || !v || typeof v !== "object" || Array.isArray(v)
      || Object.keys(v).some(k => k !== "confirm") || v.confirm !== operationConfirm[action]) throw new Error("Explicit testnet confirmation required");
  return [PYTHON, CLIENT, action];
}
async function runWsl(args: string[], timeoutMs: number): Promise<RunResult> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 130000) throw new Error("Invalid timeout");
  return await new Promise((resolve, reject) => {
    const child = spawn(WSL, ["-d", DISTRO, "--exec", ...args], {
      shell: false, windowsHide: true, stdio: ["ignore","pipe","pipe"],
    });
    let stdout = "", stderr = "", finished = false, timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    const finish = (error?: Error, code?: number | null) => {
      if (finished) return; finished = true; clearTimeout(timeout);
      if (error) reject(error); else resolve({ok:code===0 && !timedOut,stdout,stderr,timedOut});
    };
    const append = (target: "stdout" | "stderr", piece: Buffer) => {
      const chunk = piece.toString("utf8");
      if (target === "stdout") stdout += chunk; else stderr += chunk;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 65536) {
        child.kill(); finish(new Error("Ember output exceeded limit"));
      }
    };
    child.stdout.on("data", (piece: Buffer) => append("stdout",piece));
    child.stderr.on("data", (piece: Buffer) => append("stderr",piece));
    child.on("error",(e:Error)=>finish(e));
    child.on("close",code=>finish(undefined,code));
  });
}
async function authorized(request: FastifyRequest): Promise<boolean> {
  if (request.method !== "GET" && request.method !== "POST") return false;
  if (!isLoopbackAddress(request.ip) || !isLoopbackHost(request.hostname)) return false;
  if (request.headers.origin) {
    try {
      const url = new URL(request.headers.origin);
      if (url.protocol !== "http:" || !isLoopbackHost(url.hostname)) return false;
    } catch { return false; }
  }
  try {
    const ops = await agentOpsInstance();
    return !!ops && resolveHttpIdentity(ops,request).kind === "owner";
  } catch (e) {
    if (e instanceof AgentOpsError) return false;
    return false;
  }
}
let busy = false;
function shorten(result: RunResult) {
  return { ok:result.ok, text:result.stdout.slice(0,12000),
    error:result.stderr.slice(0,2000),timedOut:result.timedOut };
}
export async function registerEmberWorkshopRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (req, reply) => {
    if (!req.url.startsWith("/api/workshop/ember/")) return;
    if (!await authorized(req)) return reply.code(403).send({ok:false,error:"Owner session required in local Workshop"});
  });
  app.get("/api/workshop/ember/status", async(_req,reply) => {
    if (busy) return reply.code(409).send({ok:false,error:"Ember tool is busy"});
    busy=true;
    try {
      const node=await runWsl(["/bin/systemctl","is-active","ember-node.service"],20000);
      const ready=await runWsl(["/usr/bin/curl","-fsS","--max-time","6","http://127.0.0.1:19192/readyz"],15000);
      const report=await runWsl(["/bin/cat",REPORT],15000);
      const doctor=await runWsl([PYTHON,CLIENT,"doctor"],45000);
      return {ok:true,node:{active:node.ok&&node.stdout.trim()==="active",ready:ready.ok&&ready.stdout.trim()==="ready"},
        observation:report.ok?report.stdout.slice(0,7000):null,
        client:{installed:doctor.ok,diagnostic:(doctor.stdout||doctor.stderr).slice(0,2500)},
        snapshotAt:new Date().toISOString(),testnet:true};
    } catch(e){return reply.code(503).send({ok:false,error:"Ember diagnostic unavailable"});}
    finally{busy=false;}
  });
  app.post("/api/workshop/ember/:action", async (req,reply) => {
    const action=(req.params as {action:string}).action;
    if (!["chat","init","faucet","fund"].includes(action)) return reply.code(404).send({ok:false,error:"Unknown action"});
    if (busy) return reply.code(409).send({ok:false,error:"Ember tool is busy"});
    let args: string[]; let timeout=70000;
    try {
      if (action === "chat") {
        const {prompt,maxTokens,strong}=validateEmberChat(req.body);
        args=[PYTHON,CLIENT,"chat",prompt,"--max-tokens",String(maxTokens),...(strong?["--strong"]:[])];
        timeout=125000;
      } else args=validateEmberAction(action,req.body);
    } catch (e) {return reply.code(400).send({ok:false,error:e instanceof Error?e.message:"Invalid action"});}
    busy=true;
    try {
      const result=await runWsl(args,timeout);
      return reply.code(result.ok?200:502).send({...shorten(result),operation:action,mayHaveSucceeded:!result.ok});
    } catch {return reply.code(503).send({ok:false,error:"Ember subprocess unavailable; result may be uncertain",mayHaveSucceeded:true});}
    finally{busy=false;}
  });
}
