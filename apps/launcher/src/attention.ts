import type { DataSnapshot } from "./workshopResource";

type Sheet = { id: string; agent: string; date: string; question: string; note: string; answer: string; closed: boolean; suggestions?: string };
type Task = { id: string; title: string; reason: string; ownerReason: string; projectId?: string; agentId: string; discussionKey?: string; updatedAt: string; nextStep?: string };
type Goal = { goalId: string; by: string; text: string; title: string; reason: string; discussionKey?: string; at: string };
type Grant = { id: string; agentLabel: string; reason: string; requestExpiresAt: string };
type Operation = { digest: string; client: string; at: string; operation: string; reason: string; summary: string; channel?: string };
export type Sources = {
  sheet: DataSnapshot<{ pending: number; questions: Sheet[] }>;
  agents: DataSnapshot<{ questions: Task[]; goalQuestions?: Goal[]; grantRequests?: Grant[]; incomplete?: boolean }>;
  bridge: DataSnapshot<{ pending: Operation[] }>;
};

export const categories = { urgent: "Срочно", decision: "Требуется решение", technical: "Техническое" };
export const sources = { task: "Задачи", goal: "Цели", sheet: "Реестр", grant: "Доверенности", bridge: "Мост" };
export const sourceOf = (target: string) => target.split(":")[0] as keyof typeof sources;
export type Deferrals = Record<string, number>;
type Entry = {
  id: string; title: string; reason: string; consequence: string; category: keyof typeof categories;
  author: string; taskId?: string; projectId?: string; revision: string; discussionKey?: string;
};
export type AttentionRow = Entry & { targets: string[]; version: string; canDefer: boolean; until?: number };
export type AttentionView = { rows: AttentionRow[]; count?: number; warnings: string[]; deferred: number; wakeAt?: number };

export function readDeferrals(raw: string | null, now: number): Deferrals {
  try {
    const values: Deferrals = {};
    for (const [id, at] of Object.entries(JSON.parse(raw ?? "{}"))) {
      if (/^[a-z0-9]+-[a-z0-9]+$/.test(id) && typeof at === "number" && at > now && at <= now + 86400_000) values[id] = at;
    }
    return values;
  } catch { return {}; }
}

// Local display preferences contain only a fingerprint and an expiry. Never use this for authorization.
function fingerprint(value: string) {
  let a = 2166136261, b = 5381;
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ value.charCodeAt(i);
  }
  return (a >>> 0).toString(36) + "-" + (b >>> 0).toString(36);
}

const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ");
const classify = (reason: string, kind = "") => /^(?:срочно|сегодня до \d\d?[:.]\d\d)(?:\s|[:!.]|$)/i.test(reason.trim())
  ? "urgent" : kind === "external_barrier" ? "technical" : "decision";
const reference = /\b[tg]-\d{8}-[a-f0-9]{8}\b/g;

export function projectAttention(data: Sources, deferrals: Deferrals, now: number): AttentionView {
  const warnings: string[] = [];
  const rows = new Map<string, AttentionRow>();
  let wakeAt: number | undefined;
  const wake = (at: number) => { if (at > now && (!wakeAt || at < wakeAt)) wakeAt = at; };
  function fresh<T>(source: DataSnapshot<T>, label: string) {
    if ((source.state === "ready" || source.state === "empty") && source.value) return source.value;
    const detail = source.state === "loading" || source.state === "idle" ? "загрузка" :
      source.state === "forbidden" || source.state === "unauthorized" ? "нет доступа" : "нет свежих данных";
    warnings.push(label + " · " + detail);
  }
  const agents = fresh(data.agents, "Вопросы агентов");
  const sheet = fresh(data.sheet, "Реестр");
  const bridge = fresh(data.bridge, "Мост");
  if (agents?.incomplete) warnings.push("Очередь задач загружена не полностью");

  function add(entry: Entry) {
    if (rows.has(entry.id)) return;
    const version = fingerprint(JSON.stringify([entry.id, entry.revision, entry.reason]));
    const canDefer = entry.category !== "urgent" && sourceOf(entry.id) !== "bridge";
    const until = canDefer && deferrals[version] > now ? deferrals[version] : undefined;
    if (until) wake(until);
    rows.set(entry.id, { ...entry, targets: [entry.id], version, canDefer, until });
  }
  for (const t of agents?.questions ?? []) {
    if (!t.ownerReason) continue;
    add({ id: "task:" + t.id, title: t.title, taskId: t.id, projectId: t.projectId, author: t.agentId, discussionKey: t.discussionKey,
      reason: t.reason, category: classify(t.reason, t.ownerReason), revision: t.discussionKey ?? t.updatedAt,
      consequence: t.nextStep || "После ответа задача вернётся в очередь." });
  }
  for (const g of agents?.goalQuestions ?? []) {
    add({ id: "goal:" + g.goalId, title: g.title, author: g.by, reason: g.text, category: classify(g.text, g.reason), discussionKey: g.discussionKey,
      revision: g.discussionKey ?? g.at, consequence: "Ответ сохранится в цели и будет доступен исполнителю." });
  }
  for (const g of agents?.grantRequests ?? []) {
    const expires = Date.parse(g.requestExpiresAt);
    if (!Number.isFinite(expires)) { warnings.push("Неизвестен срок запроса доверенности"); continue; }
    if (expires <= now) continue;
    wake(expires);
    add({ id: "grant:" + g.id, title: "Доверенность · " + g.agentLabel, author: g.agentLabel, reason: g.reason,
      revision: g.requestExpiresAt, category: "urgent", consequence: "При одобрении агент получит указанные права. Запрос до " +
        new Date(expires).toLocaleTimeString("ru-RU") + "." });
  }

  const numbers = new Map<string, number>();
  const open = sheet?.questions.filter(q => !q.closed && !q.answer.trim()) ?? [];
  for (const q of sheet?.questions ?? []) numbers.set(q.id, (numbers.get(q.id) ?? 0) + 1);
  if (sheet && open.length !== sheet.pending) warnings.push("Список реестра расходится с его счётчиком");
  for (const q of open) {
    if (numbers.get(q.id) !== 1 || !/^\d{1,20}$/.test(q.id)) {
      warnings.push("Реестр · проверь номер вопроса " + q.id + ". Ответ заблокирован.");
      continue;
    }
    const refs = [...new Set((q.question + "\n" + q.note).match(reference) ?? [])];
    const ref = refs.length === 1 ? refs[0] : undefined;
    const linked = ref && rows.get((ref.startsWith("t-") ? "task:" : "goal:") + ref);
    const id = "sheet:" + q.id;
    if (linked && normalize(linked.reason) === normalize(q.question)) {
      linked.targets.push(id);
      continue;
    }
    add({ id, discussionKey: id, title: "Вопрос №" + q.id + " · " + q.agent, author: q.agent, reason: q.question,
      revision: JSON.stringify([q.date, q.agent, q.note, q.suggestions]), category: classify(q.question),
      taskId: ref?.startsWith("t-") ? ref : undefined, consequence: "Окончательный ответ попадёт в исходный реестр." });
  }
  const operations = new Map<string, string | null>();
  for (const op of bridge?.pending ?? []) {
    const id = "bridge:" + op.digest;
    const signature = JSON.stringify([op.client, op.operation, op.summary, op.reason, op.channel]);
    if (!op.digest || (operations.has(id) && operations.get(id) !== signature)) {
      operations.set(id, null);
      rows.delete(id);
      warnings.push("Мост · не удалось однозначно определить запрос");
      continue;
    }
    operations.set(id, signature);
    add({ id, title: "Мост · " + op.operation, author: op.client, reason: op.reason || op.summary,
      category: "technical", revision: op.at, consequence: "Одобрение разрешит только эту операцию один раз." });
  }
  const order = Object.keys(categories);
  const list = [...rows.values()].sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
  return { rows: list, warnings: [...new Set(warnings)], count: warnings.length ? undefined : list.length,
    deferred: list.filter(r => r.until).length, wakeAt };
}

/** One answer can close several questions only when they ask exactly the same and each has a single destination. */
export function sameQuestions(rows: AttentionRow[]): AttentionRow[][] {
  const groups = new Map<string, AttentionRow[]>();
  for (const row of rows) if (!row.until && row.discussionKey && row.targets.length === 1 && row.category !== "technical" && ["task", "goal", "sheet"].includes(sourceOf(row.id))) {
    const key = normalize(row.reason).toLowerCase(); groups.set(key, [...groups.get(key) ?? [], row]);
  }
  return [...groups.values()].filter(group => group.length > 1);
}

export function selectAttention(rows: AttentionRow[], filter: string, source: string, query: string) {
  const term = normalize(query).toLowerCase();
  return rows.filter(row => (filter === "deferred" ? !!row.until : !row.until && (filter === "active" || filter === row.category))
    && (!source || row.targets.some(target => sourceOf(target) === source))
    && (!term || [row.title, row.reason, row.consequence, row.author, row.projectId, row.taskId, ...row.targets]
      .some(field => field && normalize(field).toLowerCase().includes(term))));
}
