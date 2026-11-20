/**
 * Health of the free API models that api_free and buzha_free run on (one record per provider/model, shared by both).
 * 20.11.2026: goal step 14 burned four attempts — Gemma 4 31B answered 429 upstream every time, and the next model
 * (ERNIE preview) returned no text, which counted as a process failure, so the same pair was tried again and again.
 *
 *   - a model that answered 429, refused or returned no text cools down (10 min, then 30, 60, up to 4 h) and goes last;
 *   - a model whose tool loop was accepted by the Acceptor is "proven" and goes first while it is not cooling down;
 *   - a success clears the cooling.
 * Proven models are persisted; cooling is in memory only (a restart gives every model a fresh chance).
 */
export type FreeModelKey = { provider: string; providerModelId: string };
type Record = { failures: number; until?: number; lastReason?: string; proven?: { taskId: string; at: string } };

const STEPS_MS = [10, 30, 60, 120, 240].map(minutes => minutes * 60_000);
const key = (model: FreeModelKey) => `${model.provider}/${model.providerModelId}`;

export class FreeModelHealth {
  private records = new Map<string, Record>();
  private persist?: (state: { proven: Array<{ model: string; taskId: string; at: string }> }) => Promise<void>;
  constructor(private readonly now: () => number = Date.now) {}

  configure(options: { proven?: Array<{ model: string; taskId: string; at: string }>; persist?: FreeModelHealth["persist"] }): void {
    this.persist = options.persist;
    for (const item of options.proven ?? []) this.record(item.model).proven = { taskId: item.taskId, at: item.at };
  }

  private record(id: string): Record {
    let record = this.records.get(id);
    if (!record) { record = { failures: 0 }; this.records.set(id, record); }
    return record;
  }

  failure(model: FreeModelKey, reason: string): void {
    const record = this.record(key(model));
    record.until = this.now() + STEPS_MS[Math.min(record.failures, STEPS_MS.length - 1)];
    record.failures += 1;
    record.lastReason = reason.slice(0, 200);
  }

  success(model: FreeModelKey): void {
    const record = this.record(key(model));
    record.failures = 0; record.until = undefined; record.lastReason = undefined;
  }

  async prove(model: FreeModelKey, taskId: string): Promise<void> {
    this.success(model);
    this.record(key(model)).proven = { taskId, at: new Date(this.now()).toISOString() };
    await this.persist?.({ proven: [...this.records].flatMap(([id, record]) => record.proven ? [{ model: id, ...record.proven }] : []) }).catch(() => undefined);
  }

  /** When the first of these models is ready again; undefined when one of them is ready now. */
  readyAt(models: FreeModelKey[]): string | undefined {
    if (!models.length || models.some(model => !this.cooling(model))) return undefined;
    return new Date(Math.min(...models.map(model => this.records.get(key(model))!.until!))).toISOString();
  }

  cooling(model: FreeModelKey): boolean { const until = this.records.get(key(model))?.until; return Boolean(until && until > this.now()); }
  proven(model: FreeModelKey): boolean { return Boolean(this.records.get(key(model))?.proven); }

  /** Proven and ready first, then the other ready ones in their order, cooling ones last (soonest back first). */
  order<T extends FreeModelKey>(models: T[]): T[] {
    const rank = (model: T) => this.cooling(model) ? 2 : this.proven(model) ? 0 : 1;
    return models.map((model, index) => ({ model, index })).sort((a, b) => rank(a.model) - rank(b.model)
      || (rank(a.model) === 2 ? (this.records.get(key(a.model))!.until! - this.records.get(key(b.model))!.until!) : 0) || a.index - b.index).map(item => item.model);
  }
}

/** The one instance api_free and buzha_free share; agent-ops/index.ts loads and persists its proven models. */
export const freeModelHealth = new FreeModelHealth();
