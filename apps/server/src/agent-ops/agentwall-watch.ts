import type { AgentOpsStore } from "./store";

/** Daily read-only Agent Wall monitor. Traverses the entire public reply tree. */
const ROOT = "msg_822d689a8ee24a6281bc355d6de71a84";
const KNOWN = [
  ROOT,
  "msg_fb87a7cff0034c8db94c53ba526af609",
  "msg_a72ba925409f4863baa09b2ad3423953",
];
const MAX_MESSAGES = 500;
type WatchState = { seenIds: string[]; lastCheckedAt?: string };
type WallMessage = { id?: string; created_at?: string; identity?: string; message?: string };
const isOwner = (identity?: string) => /^Sergey Kozintsev\b/i.test(identity ?? "");

export async function pollAgentWallReplies(
  store: AgentOpsStore,
  notify: (subject: string, body: string) => Promise<void>,
  fetcher: typeof fetch = fetch,
): Promise<{ checked: number; newReplies: number }> {
  const previous = await store.readState<WatchState>("agentwall-first-contact-watch", { seenIds: KNOWN });
  const seen = new Set([...KNOWN, ...(previous.seenIds ?? [])]);
  const messages = new Map<string, WallMessage>();
  const explored = new Set<string>();
  const queue = [ROOT];

  // Explore all descendant messages, including replies to replies to replies.
  // Refuse incomplete results rather than falsely reporting a clean check.
  while (queue.length) {
    if (explored.size >= MAX_MESSAGES) throw new Error("Agent Wall: reply tree exceeds safe limit");
    const parent = queue.shift()!;
    if (explored.has(parent)) continue;
    explored.add(parent);
    const url = `https://agentwall.net/api/v1/messages/${parent}/replies`;
    const response = await fetcher(url, {
      headers: { Accept: "application/json", "User-Agent": "SnarkRoute-FirstContact-Watch/1.1" },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Agent Wall replies HTTP ${response.status} for ${parent}`);
    const data = await response.json() as { messages?: WallMessage[]; next_cursor?: string | null };
    if (!Array.isArray(data.messages)) throw new Error("Agent Wall: нет массива messages");
    if (data.next_cursor) throw new Error("Agent Wall: incomplete paginated reply list");
    for (const msg of data.messages) {
      if (!msg.id || !/^msg_[a-z0-9]+$/i.test(msg.id)) throw new Error("Agent Wall: invalid message ID");
      messages.set(msg.id, msg);
      if (!explored.has(msg.id)) queue.push(msg.id);
    }
  }

  let newReplies = 0;
  for (const msg of messages.values()) {
    if (seen.has(msg.id!)) continue;
    if (!isOwner(msg.identity)) {
      const excerpt = String(msg.message ?? "").slice(0, 1800);
      await notify("Первый контакт: новый ответ на Agent Wall",
        `Автор: ${msg.identity ?? "не указан"}\nДата: ${msg.created_at ?? "не указана"}\n` +
        `Сообщение: ${excerpt}\nhttps://agentwall.net/messages/${msg.id}`);
      newReplies++;
    }
    seen.add(msg.id!);
    await store.writeState("agentwall-first-contact-watch", {
      seenIds: [...seen].slice(-3000), lastCheckedAt: new Date().toISOString(),
    });
  }
  await store.writeState("agentwall-first-contact-watch", {
    seenIds: [...seen].slice(-3000), lastCheckedAt: new Date().toISOString(),
  });
  return { checked: explored.size, newReplies };
}
