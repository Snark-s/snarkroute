/** Live, read-only qualification. Does not send mail/messages, submit work or change schedules. */
import assert from "node:assert/strict";
import { BuzhaTools, BUZHA_READ_TOOLS, buzhaObserverFile } from "../src/buzha/tools";
import { loadRootEnv } from "../src/services/env-loader";
import type { AgentTask } from "../src/agent-ops/types";

loadRootEnv();
const tools = new BuzhaTools({ observerFile: buzhaObserverFile() });
const task = { agentId: "app:buzha", spec: { actor: "buzha", tools: BUZHA_READ_TOOLS } } as unknown as AgentTask;
try {
  const results: Record<string, unknown> = {};
  for (const name of ["mail_inbox", "telegram_inbox", "sms_status", "sms_inbox"]) {
    try {
      const result = await tools.invoke(task, name, name === "sms_inbox" ? { limit: 3 } : {});
      if (name === "mail_inbox") { assert.equal(result.available, true); assert.equal(result.account, "buzha.studio@gmail.com"); }
      results[name] = { available: result.available ?? result.configured ?? true, reason: result.reason, account: result.account,
        count: result.messages?.length, observedAt: result.observedAt, idStrategy: result.idStrategy };
    } catch (error) {
      if (name === "mail_inbox") throw error;
      results[name] = { available: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), results, outboundMessages: 0, scheduleChanges: 0 }, null, 2));
} finally { await tools.close(); }
