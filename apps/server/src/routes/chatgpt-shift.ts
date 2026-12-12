import type { FastifyInstance } from "fastify";
import type { AgentOps } from "../agent-ops";
import { AgentOpsError } from "../agent-ops/tasks";
import { CHATGPT_SHIFT_CLIENT, ShiftRefused, chatgptShift } from "../agent-ops/chatgpt-shift";
import type { AgentIdentity } from "../agent-ops/types";
import { openChatgptBrowserTask } from "../agent-ops/chatgpt-browser-task";
import { resolveHttpIdentity } from "./agent-ops";

/** The ChatGPT shift's side of the board (agent-ops/chatgpt-shift.ts), reached through SnarkBridge. */
export function registerChatgptShiftRoutes(app: FastifyInstance, ready: Promise<AgentOps>) {
  const who = (identity: AgentIdentity) => {
    if (identity.id === CHATGPT_SHIFT_CLIENT) return identity.id;
    if (identity.kind === "owner") return "owner";
    throw new AgentOpsError("SHIFT_ONLY", "Смену берёт только ChatGPT, подключённый к SnarkBridge.", {}, 403);
  };
  const handle = (fn: (ops: AgentOps, by: string, body: any) => Promise<unknown> | unknown) => async (request: any, reply: any) => {
    try { const ops = await ready; return { ok: true, ...(await fn(ops, who(resolveHttpIdentity(ops, request)), request.body ?? {})) as object }; }
    catch (error) {
      const status = error instanceof ShiftRefused || error instanceof AgentOpsError ? error.status : 503;
      const code = error instanceof ShiftRefused ? error.code.toUpperCase() : error instanceof AgentOpsError ? error.code : "SHIFT_UNAVAILABLE";
      return reply.code(status).send({ ok: false, code, error: String(error instanceof Error ? error.message : error) });
    }
  };
  const root = "/api/agent-ops/chatgpt-shift";
  app.post(`${root}/next`, handle(async (ops, by) => {
    // The check-in makes the executor available: waiting text/analysis tasks are routed to it within seconds,
    // and next() waits briefly for them, so the shift that opened the door also gets the first ticket.
    chatgptShift.checkIn();
    await ops.tasks.refreshExecutorProbes(true).catch(() => undefined);
    return chatgptShift.next(by);
  }));
  // D-29: the owner's own browser order from the ChatGPT chat; only the ChatGPT client itself, never the owner's session here.
  app.post(`${root}/browser-task`, async (request: any, reply: any) => {
    try {
      const ops = await ready;
      return { ok: true, ...await openChatgptBrowserTask(ops, chatgptShift, resolveHttpIdentity(ops, request), request.body ?? {}) };
    } catch (error) {
      const status = error instanceof AgentOpsError ? error.status : 503;
      return reply.code(status).send({ ok: false, code: error instanceof AgentOpsError ? error.code : "SHIFT_UNAVAILABLE", error: String(error instanceof Error ? error.message : error) });
    }
  });
  app.post(`${root}/read`, handle((_ops, by, body) => chatgptShift.read(body.ticket_id, body.path, by)));
  app.post(`${root}/save`, handle((_ops, by, body) => chatgptShift.save(body.ticket_id, body.path, body.content, by)));
  app.post(`${root}/done`, handle((_ops, by, body) => chatgptShift.done(body.ticket_id, body.summary, body.model, by)));
  app.post(`${root}/fail`, handle((_ops, by, body) => chatgptShift.fail(body.ticket_id, body.reason, by)));
  app.get(`${root}/board`, handle(() => ({ present: chatgptShift.present(), lastSeenAt: chatgptShift.lastSeenAt() ?? null, tickets: chatgptShift.board() })));
}
