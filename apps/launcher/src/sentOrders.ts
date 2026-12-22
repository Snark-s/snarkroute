/** What was sent from «Сегодня» in this browser: enough to find the task or to repeat the wording. The task itself lives in the queue. */
export type SentOrder = { taskId: string; at: string; text: string; projectId?: string; project?: string; workspace?: string };
const KEY = "snarkroute.workshop.sent", LIMIT = 20;
export function readSentOrders(): SentOrder[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((item): item is SentOrder => Boolean(item) && typeof item.taskId === "string" && typeof item.text === "string" && Number.isFinite(Date.parse(item.at))).slice(0, LIMIT) : [];
  } catch { return []; }
}
export function rememberOrder(order: SentOrder): SentOrder[] {
  const next = [order, ...readSentOrders().filter(item => item.taskId !== order.taskId)].slice(0, LIMIT);
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* the task is saved on the server anyway */ }
  return next;
}
