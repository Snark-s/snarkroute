import type { ActivitySample, OwnerActivity } from "./activity";
import type { Lease } from "./resources";

/**
 * The owner starts working in Blender or a render begins: a local model that only sits in memory gives it back.
 * Only runtimes that load the model again by themselves on the next request are touched. A working model, a held
 * reservation and a runtime with a manual start are left alone.
 */
export type IdleModelRelease = { at: string; runtimeId: string; label: string; models: string[]; vramMiB?: number; why: string; confirmed: boolean; error?: string };
type Runtime = { id: string; label: string; busy: boolean; resourceClaim: string; residentModelIds?: string[]; residentVramMiB?: Record<string, number> };
type Deps = {
  enabled: () => boolean;
  runtimes: () => Promise<Runtime[]>;
  /** Asks the runtime to unload. For Ollama it is keep_alive 0: a request already running is finished first. */
  unload: (runtimeId: string) => Promise<unknown>;
  loadsOnDemand: (runtimeId: string) => boolean;
  leases: () => Lease[];
  /** When the Workshop last gave back a reservation of this runtime. */
  lastUsedAt: (runtimeId: string) => number | undefined;
  ownProcesses: string[];
  save: (releases: IdleModelRelease[]) => Promise<void>;
  now?: () => number;
};
/** Between two turns of one conversation a model is not idle yet. */
export const IDLE_BEFORE_RELEASE_MS = 3 * 60_000;
const LOOK_EVERY_MS = 60_000, AGAIN_AFTER_MS = 10 * 60_000;

export class IdleModels {
  private lookedAt = 0;
  private asked = new Map<string, number>();
  private running = false;
  constructor(private readonly deps: Deps, private log: IdleModelRelease[] = []) {}
  releases(): IdleModelRelease[] { return structuredClone(this.log); }
  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Models the preview may promise to free: the same rules as the release itself, without the owner's load. */
  async idle(samples: ActivitySample[]): Promise<Runtime[]> {
    const own = new Set(this.deps.ownProcesses), latest = samples.at(-1);
    // Ollama does not tell whether it is answering somebody outside the Workshop: the GPU of its processes does.
    if (!latest?.ok || latest.processes.some(item => own.has(item.name) && item.gpuPercent >= 5)) return [];
    const held = new Set(this.deps.leases().map(lease => lease.runtimeId));
    return (await this.deps.runtimes()).filter(row => !row.busy && row.resourceClaim === "resident" && row.residentModelIds?.length && this.deps.loadsOnDemand(row.id)
      && !held.has(row.id) && this.now() - (this.deps.lastUsedAt(row.id) ?? 0) >= IDLE_BEFORE_RELEASE_MS);
  }

  async check(activity: OwnerActivity, samples: ActivitySample[]): Promise<IdleModelRelease[]> {
    const now = this.now();
    if (this.running || !this.deps.enabled() || activity.confidence !== "measured" || !activity.apps?.length || now - this.lookedAt < LOOK_EVERY_MS) return [];
    this.running = true; this.lookedAt = now;
    const done: IdleModelRelease[] = [];
    try {
      for (const row of await this.idle(samples)) {
        if (now - (this.asked.get(row.id) ?? 0) < AGAIN_AFTER_MS && this.asked.has(row.id)) continue;
        this.asked.set(row.id, now);
        const sizes = row.residentModelIds!.map(id => row.residentVramMiB?.[id]);
        const entry: IdleModelRelease = { at: new Date(now).toISOString(), runtimeId: row.id, label: row.label, models: [...row.residentModelIds!], why: activity.apps.join(", "), confirmed: false,
          ...(sizes.every(size => size !== undefined) ? { vramMiB: sizes.reduce<number>((sum, size) => sum + size!, 0) } : {}) };
        try {
          await this.deps.unload(row.id);
          const left = (await this.deps.runtimes()).find(item => item.id === row.id)?.residentModelIds ?? [];
          entry.confirmed = !entry.models.some(id => left.includes(id));
          if (!entry.confirmed) entry.error = "Модель ещё в памяти.";
        } catch (error) { entry.error = error instanceof Error ? error.message.slice(0, 200) : String(error); }
        done.push(entry);
      }
      if (done.length) { this.log = [...done, ...this.log].slice(0, 20); await this.deps.save(this.log); }
    } catch { /* No fresh list of runtimes: nothing is unloaded blindly. */ }
    finally { this.running = false; }
    return done;
  }
}
