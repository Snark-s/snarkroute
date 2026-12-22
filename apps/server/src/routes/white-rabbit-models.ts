import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { assertSubscriptionPick, subscriptionModelOptions, type SubscriptionModelOptions, type SubscriptionPick } from "../services/subscription-models";

/** The two jobs of White Rabbit that a subscription model does. The short retelling on the card stays on a free model. */
export const RABBIT_ROLES = ["drafts", "triage"] as const;
export type RabbitRole = typeof RABBIT_ROLES[number];
/** The same defaults stand in rabbit_models.py: 22.12.2026, owner: applications by Claude Opus, sorting by ChatGPT. */
export const RABBIT_DEFAULTS: Record<RabbitRole, SubscriptionPick> = {
  drafts: { provider: "claude-subscription", model: "opus" }, triage: { provider: "codex-subscription", model: "default" }
};
const pick = z.object({ provider: z.enum(["codex-subscription", "claude-subscription"]), model: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/), effort: z.string().regex(/^[a-z]{2,16}$/).optional() });
export const rabbitModelBody = z.object({ role: z.enum(RABBIT_ROLES), choice: pick.strict().nullable() }).strict();
type Saved = Partial<Record<RabbitRole, SubscriptionPick & { updatedAt?: string }>>;

export class RabbitModels {
  constructor(private readonly home: string, private readonly options: () => Promise<SubscriptionModelOptions> = subscriptionModelOptions) {}
  private async saved(): Promise<Saved> {
    try {
      const raw = JSON.parse(await readFile(join(this.home, "models.json"), "utf8")) as Record<string, unknown>, out: Saved = {};
      for (const role of RABBIT_ROLES) { const parsed = pick.passthrough().safeParse(raw[role]); if (parsed.success) out[role] = parsed.data as Saved[RabbitRole]; }
      return out;
    } catch { return {}; }
  }
  async view() {
    const [saved, options] = await Promise.all([this.saved(), this.options()]);
    return { choices: { drafts: saved.drafts ?? null, triage: saved.triage ?? null }, defaults: RABBIT_DEFAULTS, options };
  }
  /** null returns the role to its default. */
  async set(role: RabbitRole, choice: SubscriptionPick | null) {
    if (choice) assertSubscriptionPick(choice, await this.options());
    const next: Saved = { ...await this.saved() };
    if (choice) next[role] = { ...choice, updatedAt: new Date().toISOString() }; else delete next[role];
    await mkdir(this.home, { recursive: true });
    const file = join(this.home, "models.json"), tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 1), "utf8"); await rename(tmp, file);
    return next[role] ?? null;
  }
}
