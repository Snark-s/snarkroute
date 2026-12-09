import type { ScheduleJob } from "../agent-ops/schedules";
import type { AgentIdentity, TaskSpec } from "../agent-ops/types";
import { moscowDay, outreachConnected, OUTREACH_TOOLS, OUTREACH_WRITERS, partnerOutreachPrompt } from "./partner-outreach";
import { READER_TOOLS } from "./web-reader";

/** Research reads public pages from the server (owner, 28.11.2026: «Читать без браузера»), so the mailing does not
 * depend on Buzha's Chrome window; the owner's mailbox only through the outreach tools. */
export const PARTNER_OUTREACH_TASK_TOOLS = [...READER_TOOLS, "memory_read", "workspace_read", "workspace_write", ...OUTREACH_TOOLS];

export function partnerOutreachContract(): Partial<TaskSpec> {
  return {
    expectedResult: "answer.md с журналом рассылки за сутки: найдено, проверено, отклонено и отправлено; для каждого письма компания, email, тема, queueId для очереди или Gmail ID для черновика/отправки, фактический статус; ответы партнёров, отказы доставки, конкретная причина недобора.",
    checks: [{ type: "file_content", path: "answer.md" }, { type: "tool_observations" }, { type: "tool_used", tool: "outreach_status" }, { type: "tool_scope", allowed: PARTNER_OUTREACH_TASK_TOOLS }],
    criteria: [{ id: "outreach-report", description: "Рассылка проведена по правилам поручения: состояние почты прочитано через outreach_status; каждое заявленное письмо подтверждено результатом outreach_send с queueId (очередь) или Gmail ID (черновик/отправка), очередь не выдаётся за отправку; кандидаты не из реестра охваченных; отчёт содержит числа, письма, ответы, отказы и конкретную причину недобора. Ноль писем допустим при честной причине (лимит, пауза, нет подтверждённых кандидатов).", review: "model", checkIndexes: [0, 1, 2, 3] }],
    // Owner, 28.11.2026: letters only from a strong model. No free fallback: with Codex and Claude closed the task
    // waits for them for up to 10 hours (the send tool refuses any other writer anyway).
    // 30.11.2026: was 720 minutes, above normalizeSpec's 600 cap — every daily run since 28.11 was refused with
    // «Некорректный бюджет», and Buzha's inbox recovery then resubmitted the prompt as an ordinary task without
    // the mailbox tools, which burned Codex on a sub-task that could never send. No "delegate" in the tool list:
    // the mailing never leaves Buzha's own writers.
    allowedExecutors: [...OUTREACH_WRITERS], executor: "buzha_codex",
    budget: { wallMinutes: 600, activeMinutes: 60, subscriptionRuns: 6, maxTurns: 40, providerCost: 0 },
    review: { forceStrong: true, maxRuns: 6 }
  };
}

export function partnerOutreachJob(deps: { submit: (identity: AgentIdentity, input: { content: string; requestKey: string; quality: "high" }, internal: { tools: string[]; contract: Partial<TaskSpec> }) => Promise<unknown>; identity: () => AgentIdentity; now?: () => Date; env?: NodeJS.ProcessEnv; claimed?: (day: string) => Promise<boolean> }): ScheduleJob {
  const env = deps.env ?? process.env;
  return {
    id: "partner.outreach", title: "Рассылка мультимедиа-партнёрам: до 3 писем в сутки с почты владельца", owner: "app:buzha", cadence: { dailyAt: "12:00" }, class: "light",
    note: "С 09.12.2026 выключено: рассылку ведёт ChatGPT через SnarkBridge, Бужа — только для связи с внешним миром (слово владельца). Вернуть задачу Бужи: PARTNER_OUTREACH_BUZHA=1.",
    // 09.12.2026, owner: «Бужа и не должна это делать». Opt-in only; ChatGPT's day (outreach-bridge.ts) is unchanged.
    enabled: () => env.PARTNER_OUTREACH_BUZHA === "1" && env.PARTNER_OUTREACH_ENABLED !== "0" && outreachConnected(env),
    run: async () => {
      const day = moscowDay((deps.now ?? (() => new Date()))());
      // 29.11.2026: ChatGPT took the day through SnarkBridge (outreach-bridge.ts): one writer a day, no Codex spent.
      if (await deps.claimed?.(day)) return { skipped: "claimed_by_chatgpt", day };
      // One task per Moscow day: a restart or a manual run the same day returns the same task while it lives.
      // After it failed or was cancelled, the owner's manual run starts a fresh one; the send tool's own day ledger
      // and Gmail SENT still cap the day at three attempts, so a rerun never adds letters beyond the limit.
      let last: unknown;
      for (let n = 1; n <= 5; n++) {
        try {
          last = await deps.submit(deps.identity(), { content: partnerOutreachPrompt(day), requestKey: n === 1 ? `partner-outreach:${day}` : `partner-outreach:${day}#${n}`, quality: "high" },
            { tools: PARTNER_OUTREACH_TASK_TOOLS, contract: partnerOutreachContract() });
        } catch (error) {
          // The key already holds this day's task with an older wording of the instruction (28.11: the reader
          // replaced the browser mid-day): Buzha's memory refuses to rebind it, so the next key of the day is used.
          if (n < 5 && /уже связан|IDEMPOTENCY/i.test(String((error as Error)?.message ?? error) + String((error as { code?: string })?.code ?? ""))) continue;
          throw error;
        }
        const state = (last as { task?: { state?: string } })?.task?.state;
        if (state !== "failed" && state !== "cancelled") return last;
      }
      return last;
    }
  };
}
