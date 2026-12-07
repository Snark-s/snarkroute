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
// Execute the versioned Workshop script directly, not a stale Ubuntu copy.
const CLIENT = "/mnt/y/Процесс/SnarkRoute/apps/server/scripts/ember-consumer.py";
const PYTHON = "/home/serge/apps/Ember/runtime-v0.10.5/venv/bin/python";
const REPORT = "/home/serge/apps/Ember/observer/REPORT.md";
const CLIENT_BALANCE = "/mnt/y/Процесс/SnarkRoute/apps/server/scripts/ember-account-check.py";
const FINANCES = "/mnt/y/Процесс/SnarkRoute/apps/server/scripts/ember-finances.py";
const PUBLIC_CONFIRM = "I UNDERSTAND EMBER REQUESTS MAY BE PUBLIC";
type RunResult = { ok: boolean; stdout: string; stderr: string; timedOut: boolean };

export function validateEmberChat(data: unknown): { prompt: string; maxTokens: number; model: string } {
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid payload");
  const v = data as Record<string, unknown>;
  if (Object.keys(v).some(key => !["prompt", "maxTokens", "model", "confirm"].includes(key))) throw new Error("Unexpected request field");
  if (v.confirm !== PUBLIC_CONFIRM) throw new Error("Confirm external processing of the prompt");
  if (typeof v.prompt !== "string" || !v.prompt.trim() || v.prompt.length > 3000
      || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v.prompt)) throw new Error("Prompt must be 1–3000 characters");
  if (typeof v.maxTokens !== "number" || !Number.isInteger(v.maxTokens) || v.maxTokens < 1 || v.maxTokens > 4096) throw new Error("maxTokens must be 1–4096");
  if (typeof v.model !== "string" || !/^ember-[a-zA-Z0-9._-]{1,110}$/.test(v.model)) throw new Error("Invalid model selector");
  return { prompt: v.prompt, maxTokens: v.maxTokens, model: v.model };
}
const operationConfirm: Record<string,string> = {
  init: "CREATE SEPARATE CONSUMER KEY",
  faucet: "CLAIM TESTNET FAUCET ONCE",
  fund: "TRANSFER 0.001 TESTNET SPARK",
  topup: "TRANSFER 1000 TESTNET SUB TO SITE CREDIT",
};
export function validateEmberAction(action: string, data: unknown): string[] {
  const v = data as Record<string,unknown>;
  if (!Object.hasOwn(operationConfirm, action) || !v || typeof v !== "object" || Array.isArray(v)
      || Object.keys(v).some(k => k !== "confirm") || v.confirm !== operationConfirm[action]) throw new Error("Explicit testnet confirmation required");
  return [PYTHON, CLIENT, action];
}
export function validEmberFinanceAccount(obj:unknown):obj is {balance:number;stake:number;address_prefix:string}{
  if(!obj || typeof obj!=="object" || Array.isArray(obj)) return false;
  const o=obj as Record<string,unknown>;
  return typeof o.balance==="number" && Number.isSafeInteger(o.balance) && o.balance>=0 &&
         typeof o.stake==="number" && Number.isSafeInteger(o.stake) && o.stake>=0 &&
         typeof o.address_prefix==="string" && /^[a-f0-9]{12}$/.test(o.address_prefix);
}
async function runWsl(args: string[], timeoutMs: number): Promise<RunResult> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 260000) throw new Error("Invalid timeout");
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
/** These exact failures happen before the client constructs/sends inference. */
export function isSafeLocalEmberRejection(stderr: string): boolean {
  return /^ERROR: (?:Prompt\/token cap exceeded|Selected model is not available)\s*$/i.test(stderr.trim());
}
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
  app.get("/api/workshop/ember/balance", async (_req, reply) => {
    if (busy) return reply.code(409).send({ ok: false, error: "Ember tool is busy" });
    busy = true;
    try {
      const result = await runWsl([PYTHON, CLIENT_BALANCE], 45000);
      if (!result.ok) return reply.code(502).send({ ok: false, error: (result.stderr || "Ember ledger query failed").slice(0,500) });
      const account = JSON.parse(result.stdout) as Record<string, unknown>;
      if (typeof account.balance !== "number" || !Number.isSafeInteger(account.balance) || account.balance < 0 ||
          typeof account.stake !== "number" || !Number.isSafeInteger(account.stake) || account.stake < 0) {
        return reply.code(502).send({ ok: false, error: "Ember ledger returned an invalid balance" });
      }
      return { ok: true, balance: account.balance, stake: account.stake,
        accountPrefix: typeof account.account_prefix === "string" ? account.account_prefix.slice(0, 12) : null,
        snapshotAt: new Date().toISOString(), testnet: true };
    } catch { return reply.code(503).send({ ok: false, error: "Ember balance unavailable" }); }
    finally { busy = false; }
  });
  app.get("/api/workshop/ember/finances", async (_req, reply) => {
    if (busy) return reply.code(409).send({ ok:false, error:"Ember tool is busy" });
    busy=true;
    try {
      const result=await runWsl([PYTHON,FINANCES],65000);
      if(!result.ok) return reply.code(502).send({ok:false,error:(result.stderr||"Ember ledger snapshot failed").slice(0,450)});
      const parsed=JSON.parse(result.stdout) as Record<string,unknown>;

      if(parsed.network!=="ember-testnet-1" || parsed.unit!=="sub" || parsed.sub_per_spark!==1000000 ||
         !validEmberFinanceAccount(parsed.consumer) || !validEmberFinanceAccount(parsed.node)) {
        return reply.code(502).send({ok:false,error:"Unexpected ledger finance snapshot"});
      }
      // Per-user gateway credit is NOT exposed by this MCP. Do not invent it.
      return {ok:true,unit:"sub",subPerSpark:1000000,consumer:parsed.consumer,node:parsed.node,
        gatewayCredit:{available:null,source:"unavailable",note:"No read-only prepaid credit endpoint in the public MCP API"},
        snapshotAt:new Date().toISOString(),testnet:true};
    } catch {return reply.code(503).send({ok:false,error:"Ember finances temporarily unavailable"});}
    finally {busy=false;}
  });
  app.get("/api/workshop/ember/models", async (_req, reply) => {
    if (busy) return reply.code(409).send({ ok: false, error: "Ember tool is busy" });
    busy = true;
    try {
      const result = await runWsl([PYTHON, CLIENT, "models"], 45000);
      if (!result.ok) return reply.code(502).send({ ok: false, error: (result.stderr || "Could not read Ember network status").slice(0,500) });
      const parsed = JSON.parse(result.stdout) as { models?: Array<{id?:unknown;label?:unknown}> };
      const models = Array.isArray(parsed.models) ? parsed.models.filter(item =>
        typeof item.id === "string" && /^ember-[a-zA-Z0-9._-]{1,110}$/.test(item.id)
      ).map(item => ({ id: item.id as string, label: typeof item.label === "string" ? item.label.slice(0,140) : item.id as string })) : [];
      return { ok: true, models, snapshotAt: new Date().toISOString() };
    } catch { return reply.code(503).send({ ok: false, error: "Cannot fetch live Ember models" }); }
    finally { busy = false; }
  });
  app.post("/api/workshop/ember/:action", async (req,reply) => {
    const action=(req.params as {action:string}).action;
    if (!["chat","init","faucet","fund","topup"].includes(action)) return reply.code(404).send({ok:false,error:"Unknown action"});
    if (busy) return reply.code(409).send({ok:false,error:"Ember tool is busy"});
    let args: string[]; let timeout=70000;
    try {
      if (action === "chat") {
        const {prompt,maxTokens,model}=validateEmberChat(req.body);
        args=[PYTHON,CLIENT,"chat",prompt,"--max-tokens",String(maxTokens),"--model",model];
        timeout=245000;
      } else args=validateEmberAction(action,req.body);
    } catch (e) {return reply.code(400).send({ok:false,error:e instanceof Error?e.message:"Invalid action"});}
    busy=true;
    try {
      const result=await runWsl(args,timeout);
      const localRejection = action === "chat" && isSafeLocalEmberRejection(result.stderr);
      return reply.code(result.ok ? 200 : localRejection ? 400 : 502)
        .send({...shorten(result),operation:action,mayHaveSucceeded:!result.ok && !localRejection});
    } catch {return reply.code(503).send({ok:false,error:"Ember subprocess unavailable; result may be uncertain",mayHaveSucceeded:true});}
    finally{busy=false;}
  });
}
