import type { CatalogEntry } from "./catalog";
import type { ResourceProfile } from "./resources";
import type { AgentTask } from "./types";

export type CatalogUse = { at: string; uses: number };
export type CatalogSpend = { calls: number; paidCalls: number; usd: number; /** Paid calls whose price the provider did not report. */ unpriced: number };

/**
 * When each instrument last really worked, from receipts that exist anyway: attempts and tool calls of the task
 * journal, and the resource measurements of local services. Opening a card is not a use. A call an agent made outside
 * a task leaves no receipt here and is not claimed.
 */
export function catalogUsage(tasks: AgentTask[], groups: Array<{ id: string; tools: string[] }>, profiles: ResourceProfile[]): Map<string, CatalogUse> {
  const found = new Map<string, CatalogUse>();
  const note = (id: string, at: string | undefined, uses = 1) => {
    if (!at || !Number.isFinite(Date.parse(at))) return;
    const old = found.get(id);
    found.set(id, { at: old && old.at > at ? old.at : at, uses: (old?.uses ?? 0) + uses });
  };
  const groupOf = new Map(groups.flatMap(group => group.tools.map(tool => [tool, `tools:${group.id}`] as const)));
  for (const task of tasks) {
    if (task.agentId.startsWith("app:")) note(`agent:${task.agentId.slice(4)}`, task.createdAt);
    for (const attempt of task.attempts) {
      if (attempt.executor !== "external" && !attempt.resourceWait) note(`executor:${attempt.executor}`, attempt.startedAt);
      for (const call of attempt.toolCalls ?? []) { const id = groupOf.get(call.tool); if (id) note(id, call.at); }
      for (const call of attempt.modelCalls ?? []) note("models:text", call.at);
    }
  }
  for (const profile of profiles) note(`service:${profile.key.split("|", 1)[0]}`, profile.lastObservedAt, profile.samples);
  return found;
}

/** What the calls of one executor cost by the providers' own reports. No report is not a zero. */
export function executorSpend(tasks: AgentTask[], executor: string): CatalogSpend {
  const spend: CatalogSpend = { calls: 0, paidCalls: 0, usd: 0, unpriced: 0 };
  for (const task of tasks) for (const attempt of task.attempts) {
    if (attempt.executor !== executor) continue;
    for (const call of attempt.modelCalls ?? []) {
      spend.calls += 1;
      if (call.tier !== "paid" && !call.costUsd) continue;
      spend.paidCalls += 1;
      if (typeof call.costUsd === "number" && Number.isFinite(call.costUsd)) spend.usd += call.costUsd; else spend.unpriced += 1;
    }
  }
  return spend;
}

/** What a group of models can be asked for, read from the models' own names: a new model is found without a code change. */
const PURPOSES: Array<{ type: string; purpose: string; name: RegExp }> = [
  { type: "image", purpose: "удаление фона", name: /background.?remov|remove.?(?:bg|background)|rembg|birefnet|\bmatt(?:e|ing)\b/i },
  { type: "image", purpose: "редактирование изображений по описанию", name: /\bedit\b|kontext|qwen-image-edit/i },
  { type: "video", purpose: "перенос движения с видео", name: /motion control/i },
  { type: "video", purpose: "говорящий персонаж", name: /\bavatar\b/i },
  { type: "video", purpose: "удаление фона", name: /background.?remov|remove.?(?:bg|background)|\bmatt(?:e|ing)\b/i },
  { type: "audio", purpose: "озвучка текста", name: /eleven (?:v\d|turbo|multilingual)|text to speech|\btts\b/i },
  { type: "audio", purpose: "генерация музыки", name: /music|lyria|suno/i },
  { type: "audio", purpose: "звуковые эффекты", name: /text to sound|\bsounds\b/i },
  { type: "model", purpose: "скелет для анимации", name: /\brig\b/i },
  { type: "model", purpose: "ретопология", name: /retopolog/i },
  { type: "model", purpose: "текстуры", name: /texture/i },
];
export function modelPurposes(type: string, models: Array<{ name: string }>): NonNullable<CatalogEntry["purposes"]> {
  return PURPOSES.filter(item => item.type === type).flatMap(item => {
    const names = [...new Set(models.filter(model => item.name.test(model.name)).map(model => model.name))];
    return names.length ? [{ purpose: item.purpose, models: names.slice(0, 12) }] : [];
  });
}
