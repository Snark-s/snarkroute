/**
 * D-29 (owner, 09.12.2026: «Но это же моя задача» · «Да, делай»): a request the owner gives ChatGPT in its own chat is
 * the owner's direct order, not a hand-off. The ChatGPT client opens the task for itself in one call and gets the
 * ticket with the task's signed token at once, so SnarkBrowser can fill and submit for it.
 *
 * What does not change (D-26): every action still belongs to a running queue task; a submission is a declared effect
 * with an independent browser_read check, reserved before the click and reconciled by the Acceptor; an unknown
 * outcome is never retried; the owner's table browser.work_policies decides sites and actions; passwords, codes,
 * CAPTCHA, payments, consent and account deletion stay with the owner.
 *
 * The task is pinned to the ChatGPT shift (no other executor, no fallback), marked as the owner's order (D-27
 * priority) and its ticket is taken only by the chat that opened it.
 */
import { mkdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { browserCheckSchema, browserEffectSchema } from "../services/snarkbrowser/actions";
import type { AgentOps } from "./index";
import { AgentOpsError } from "./tasks";
import { CHATGPT_BROWSER_KEY_PREFIX, CHATGPT_SHIFT_CLIENT, CHATGPT_SHIFT_ID, type ChatgptShift } from "./chatgpt-shift";
import type { AgentIdentity, TaskSpec } from "./types";

const effectSchema = z.object({
  key: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/), description: z.string().trim().min(3).max(500),
  browser: browserEffectSchema, check: browserCheckSchema
}).strict();

export const chatgptBrowserTaskSchema = z.object({
  /** The owner's words, as he gave them in the chat. */
  request: z.string().trim().min(5).max(8000),
  title: z.string().trim().min(3).max(120),
  url: z.string().url().max(4096).refine(value => /^https?:\/\//i.test(value), "url: http(s)"),
  /** Submissions planned in this task; none means a draft only (fill and screenshot, nothing sent). */
  effects: z.array(effectSchema).max(5).default([]),
  /** Stable per owner request: repeating it returns the same task (and its ticket while it runs). */
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_.:-]{8,150}$/)
}).strict();
export type ChatgptBrowserTaskInput = z.infer<typeof chatgptBrowserTaskSchema>;

/** Wait for the queue to start the task and put its ticket on the board. */
const TICKET_WAIT_MS = 45_000;

export async function openChatgptBrowserTask(ops: AgentOps, shift: ChatgptShift, identity: AgentIdentity, body: unknown, options: { waitMs?: number } = {}) {
  if (identity.id !== CHATGPT_SHIFT_CLIENT) throw new AgentOpsError("CHATGPT_ONLY", "Браузерную задачу владельца открывает только ChatGPT, подключённый к SnarkBridge.", {}, 403);
  const parsed = chatgptBrowserTaskSchema.safeParse(body);
  if (!parsed.success) throw new AgentOpsError("BAD_SPEC", parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ").slice(0, 1000), {}, 400);
  const input = parsed.data;
  const keys = new Set(input.effects.map(effect => effect.key));
  if (keys.size !== input.effects.length) throw new AgentOpsError("BAD_SPEC", "Ключи эффектов должны быть разными.", {}, 400);

  const sandbox = ops.registry.policyForAgent(identity.id).workspaceRoots.map(root => resolve(root)).find(root => root.endsWith(`${sep}sandbox`));
  if (!sandbox) throw new AgentOpsError("WORKSPACE_NOT_ALLOWED", "У ChatGPT нет песочницы для папки задачи.", {}, 503);
  const workdir = join(sandbox, "chatgpt-browser", input.idempotencyKey.replace(/[^A-Za-z0-9_.-]/g, "_"));
  await mkdir(workdir, { recursive: true });

  const plan = input.effects.length
    ? input.effects.map(effect => `- ${effect.key}: ${effect.description} (${effect.browser.method} ${effect.browser.url}, кнопка ${effect.browser.selector}; подтверждение «${effect.check.text}» на ${effect.check.url})`).join("\n")
    : "- Отправки нет: только черновик (заполнить и показать скриншот).";
  const spec: TaskSpec = {
    title: input.title,
    goal: [`Прямое поручение владельца из чата ChatGPT (D-29). Сайт: ${input.url}`, "", "Слова владельца:", input.request, "", "Объявленные отправки:", plan].join("\n"),
    expectedResult: "report.md: что заполнено и отправлено, что показала страница; объявленные отправки подтверждены сверкой Приёмщика.",
    checks: [{ type: "file_exists", path: "report.md" }],
    effects: input.effects,
    workspace: workdir,
    permissions: { network: true, fileWrite: true, shell: "none" },
    requirements: { kind: "text" },
    executor: CHATGPT_SHIFT_ID, allowedExecutors: [CHATGPT_SHIFT_ID],
    idempotencyKey: CHATGPT_BROWSER_KEY_PREFIX + input.idempotencyKey,
    allowDuplicate: true
  };
  const { task, deduplicated } = await ops.tasks.submit(identity, spec);
  // D-29: the owner's own order — D-27 priority over background restrictions; the task stays ChatGPT's (its browser identity).
  if (!deduplicated) await ops.tasks.prioritizeOwnerOrder(task.id, ops.registry.owner("chatgpt-d29"));

  shift.checkIn();
  await ops.tasks.refreshExecutorProbes(true).catch(() => undefined);
  const taken = await shift.next(identity.id, options.waitMs ?? TICKET_WAIT_MS, task.id);
  const current = ops.tasks.get(task.id) ?? task;
  return { taskId: task.id, deduplicated, state: current.state, reason: current.reason, ...taken,
    next: taken.ticket ? "Работай через snarkbrowser_fill / snarkbrowser_act с task_id и task_token из билета; в конце report.md и shift_done."
      : "Задача ещё не запущена: повтори browser_task_open с тем же idempotency_key через минуту, чтобы забрать билет." };
}
