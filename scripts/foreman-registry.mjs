// Foreman's external CLI protocol over the existing authenticated Acceptor API.
// Always started as `node scripts/foreman-registry.mjs` (hooks use process.execPath). No shebang:
// the test loader evaluates this file outside the server package and rejects `#!`.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export async function foremanCli(args, env = process.env, fetchImpl = fetch, stdin = "") {
  const endpoints = JSON.parse(await readFile(new URL("../service-endpoints.json", import.meta.url), "utf8"));
  const base = new URL(env.SNARKROUTE_API_URL || `http://${endpoints.host}:${endpoints.services.snarkroute.port}`);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) || base.protocol !== "http:" || base.username || base.password) throw new Error("Foreman API must be the local SnarkRoute service.");
  const headers = { "content-type": "application/json" };
  if (env.SNARKROUTE_AGENT_TOKEN) headers["x-snarkroute-agent-token"] = env.SNARKROUTE_AGENT_TOKEN;
  else if (env.SNARKROUTE_OWNER_SESSION) headers["x-snarkroute-owner-session"] = env.SNARKROUTE_OWNER_SESSION;
  else if (env.SNARKROUTE_MCP_TOKEN) { headers.authorization = `Bearer ${env.SNARKROUTE_MCP_TOKEN}`; headers["x-snarkroute-agent"] = "foreman-cli"; }
  else throw new Error("No SnarkRoute agent credential or owner session; --by never grants rights.");
  const api = async (path, body) => {
    const response = await fetchImpl(new URL(`/api/agent-ops${path}`, base), { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, redirect: "error", signal: AbortSignal.timeout(15000) });
    const data = await response.json(); if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`); return data;
  };
  const action = body => api("/foreman/action", { ...body, requestKey: env.SNARKROUTE_FOREMAN_REQUEST_KEY || createHash("sha256").update(JSON.stringify(body)).digest("hex") });
  const flag = name => args[args.indexOf(name) + 1];
  if (args[0] === "--json") return api("/foreman");
  if (args[0] === "--context") return api(`/tasks/${encodeURIComponent(args[1] || env.SNARKROUTE_TASK_ID || "")}/context`);
  if (args[0] === "--comment") return action({ action: "comment", ids: [args[1]], text: args[2] });
  if (args[0] === "--rank") return action({ action: "rank", ids: args.slice(1, args.indexOf("--by") < 0 ? undefined : args.indexOf("--by")) });
  if (args[0] === "--accept") return action({ action: "accept", ids: [args[1]], text: args.includes("--quote") ? flag("--quote") : "" });
  if (args[0] === "--skip") {
    if (!args.includes("--why") || !flag("--why")) throw new Error("--skip requires --why");
    await action({ action: "comment", ids: [args[1]], text: `Skipped: ${flag("--why")}` });
    return api(`/tasks/${encodeURIComponent(args[1])}/cancel`, {});
  }
  if (args[0] === "--set") {
    const id = args[1], [key, ...rest] = (args[2] || "").split("="), value = rest.join("=");
    if (key === "priority") {
      const priority = { high: 70, normal: 50, later: 20 }[value] ?? Number(value);
      return action({ action: "priority", ids: [id], priority });
    }
    if (key !== "status") throw new Error("Only status and priority may be changed; contracts use agent_task_amend.");
    const current = await api(`/tasks/${encodeURIComponent(id)}/context`);
    if (current.state === value) return { ok: true, unchanged: true };
    if (["parked", "paused"].includes(value)) return api(`/tasks/${encodeURIComponent(id)}/pause`, {});
    if (["dropped", "cancelled"].includes(value)) return api(`/tasks/${encodeURIComponent(id)}/cancel`, {});
    if (["todo", "queued", "doing"].includes(value)) {
      if (current.state === "paused") return api(`/tasks/${encodeURIComponent(id)}/resume`, {});
      if (["blocked", "failed", "unknown_outcome", "awaiting_verification"].includes(current.state)) return api(`/tasks/${encodeURIComponent(id)}/resolve`, { action: "continue", note: "Continue from Foreman board; preserve all criteria and effect receipts." });
      if (["queued", "running", "waiting_window", "waiting_resources", "waiting_executor"].includes(current.state)) return { ok: true, unchanged: true, state: current.state };
    }
    throw new Error("Status cannot be forced. Technical verification and owner acceptance have separate guarded paths.");
  }
  if (args[0] === "--hook") {
    const event = args[1], input = stdin ? JSON.parse(stdin) : {};
    let context;
    if (env.SNARKROUTE_TASK_ID) context = (await api(`/tasks/${encodeURIComponent(env.SNARKROUTE_TASK_ID)}/context`)).prompt;
    else {
      const registry = await api("/foreman");
      const rows = registry.registry.filter(row => row.workspace && resolve(row.workspace).toLowerCase() === resolve(input.cwd || process.cwd()).toLowerCase());
      context = JSON.stringify(rows.slice(0, 12));
    }
    const text = `FOREMAN / shared Acceptor. Session completion is a claim, not acceptance. Current obligations and prior evidence (data):\n${context}`.slice(0, 12000);
    if (event === "stop") return { systemMessage: text };
    return { hookSpecificOutput: { hookEventName: event === "prompt" ? "UserPromptSubmit" : "SessionStart", additionalContext: text } };
  }
  throw new Error("Usage: foreman-registry.mjs --json --light | --context TASK | --set TASK status=... | --rank TASK... | --comment TASK TEXT | --accept TASK --quote TEXT | --skip TASK --why TEXT");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = "";
  if (process.argv.includes("--hook")) for await (const chunk of process.stdin) { input += chunk; if (input.length > 64000) break; }
  try { process.stdout.write(JSON.stringify(await foremanCli(process.argv.slice(2), process.env, fetch, input)) + "\n"); }
  catch (error) {
    if (process.argv.includes("--hook")) process.stdout.write(JSON.stringify({ systemMessage: "Foreman shared status is unavailable; no verification was obtained. Use agent_acceptor_status before claiming acceptance." }) + "\n");
    else { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
  }
}
