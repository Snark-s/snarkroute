import { randomUUID } from "node:crypto";
import { cpus } from "node:os";
import type { OwnerActivity } from "./activity";
import type { EffectiveMode } from "./computer-mode";

/**
 * One dispatcher for GPU/VRAM, RAM, CPU and heavy disk work. A lease is granted
 * synchronously after the telemetry read, so two callers can never both count
 * the same free VRAM. Estimates are refined from measured peaks; an expired
 * lease is checked against reality before it is released.
 */

export type ResourceClass = "heavy" | "light";

export type ResourceRequest = {
  holder: string;
  agentId: string;
  purpose: string;
  taskId?: string;
  class: ResourceClass;
  origin: "owner" | "agent";
  /** Priority inherited by an executor does not authorize runtime conflicts. */
  requiresExplicitRuntimeConfirmation?: boolean;
  vramMiB?: number;
  ramMiB?: number;
  cpuSlots?: number;
  diskHeavy?: boolean;
  runtimeId?: string;
  modelId?: string;
  contextTokens?: number;
  ttlMs?: number;
};

export type Lease = Required<Pick<ResourceRequest, "holder" | "agentId" | "purpose" | "class" | "origin">> & {
  id: string;
  vramMiB: number;
  ramMiB: number;
  cpuSlots: number;
  diskHeavy: boolean;
  runtimeId?: string;
  modelId?: string;
  taskId?: string;
  profileKey?: string;
  estimateSource: "measured" | "declared" | "default" | "none";
  grantedAt: string;
  heartbeatAt: string;
  ttlMs: number;
  state: "active" | "expired_unverified";
  baselineVramMiB?: number;
  baselineRamUsedMiB?: number;
  peakVramDeltaMiB: number;
  peakRamDeltaMiB: number;
  residentVramMiB?: number;
};

export type Telemetry = {
  gpu?: { name: string; totalMiB: number; usedMiB: number; freeMiB: number; utilizationPercent: number };
  memory: { totalMiB: number; usedMiB: number; freeMiB: number };
  cpuCount: number;
  capturedAt: string;
};

export type ResourceProfile = { key: string; samples: number; peakVramMiB: number; peakRamMiB: number; lastObservedAt: string };

type RuntimeAdmission = {
  allowed: boolean;
  requiresConfirmation: boolean;
  summary: string;
  blockers: string[];
  warnings: string[];
  residentVramMiB?: number;
  residentRamMiB?: number;
};

export type RuntimeAdmissionCheck = (runtimeId: string, modelId?: string) => Promise<RuntimeAdmission>;

export type DispatcherDeps = {
  telemetry: () => Promise<Telemetry>;
  mode: () => Promise<EffectiveMode>;
  /** Measured load of the computer (owner apps, renders, other heavy processes). */
  ownerActivity: (context: { heavyLeaseActive: boolean; runtimeId?: string }) => Promise<OwnerActivity>;
  runtimeAdmission?: RuntimeAdmissionCheck;
  declaredVramMiB?: (runtimeId: string) => number | undefined;
  declaredRamMiB?: (runtimeId: string) => number | undefined;
  /** Resource measurements are valid only for the same runtime launch configuration. */
  runtimeProfileRevision?: (runtimeId: string) => string | undefined;
  /** A trusted controller enforces the configured RAM reserve continuously; global peak deltas remain diagnostic. */
  guardedRamBudget?: (runtimeId: string) => boolean;
  /** Is the work behind an expired lease still alive (task process, runtime busy)? */
  stillActive?: (lease: Lease) => Promise<boolean>;
  persist?: (state: { leases: Lease[]; profiles: ResourceProfile[] }) => Promise<void>;
  now?: () => number;
};

export type Decision = { granted: true; lease: Lease } | { granted: false; waitFor: "window" | "resources"; reason: string };

const DEFAULT_HEAVY_VRAM_MiB = 8192;
const DEFAULT_TTL_MS = 10 * 60_000;
const LIGHT_RAM_FLOOR_MiB = 2048;

export class ResourceDispatcher {
  private leases = new Map<string, Lease>();
  private recentResourceEvents: Array<{ at: string; kind: "acquired" | "released"; lease: Lease }> = [];
  /** Bounded, session-local observation of real leases, not another scheduler or task ledger. */
  recentEvents() { return this.recentResourceEvents.map(event => ({ ...event, lease: { ...event.lease } })); }
  private recordResourceEvent(kind: "acquired" | "released", lease: Lease) {
    this.recentResourceEvents.unshift({ at: new Date(this.now()).toISOString(), kind, lease: { ...lease } });
    this.recentResourceEvents.length = Math.min(60, this.recentResourceEvents.length);
  }
  private profiles = new Map<string, ResourceProfile>();
  private ownerTurns = new Map<string, { purpose: string; blockers: Set<string>; until: number }>();
  private lastHeavyRuntime?: { runtimeId: string; releasedAt: number };

  constructor(private readonly deps: DispatcherDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  restore(state: { leases?: Lease[]; profiles?: ResourceProfile[] }): void {
    // After a restart every lease is unverified until its holder is reconciled; none is dropped blindly.
    for (const lease of state.leases ?? []) this.leases.set(lease.id, { ...lease, state: "expired_unverified" });
    for (const profile of state.profiles ?? []) this.profiles.set(profile.key, profile);
  }

  list(): Lease[] { return [...this.leases.values()]; }
  listProfiles(): ResourceProfile[] { return [...this.profiles.values()]; }
  get(id: string): Lease | undefined { return this.leases.get(id); }
  /** A queued direct order may ask background work to yield at its next safe boundary.
   * Never stop processes or release another holder's lease. Expiration prevents stale gates.
   */
  requestOwnerTurn(holder: string, purpose: string): void {
    const blockers = this.list().filter(lease => lease.class === "heavy" && lease.origin === "agent").map(lease => lease.id);
    if (blockers.length) this.ownerTurns.set(holder, { purpose, blockers: new Set(blockers), until: this.now() + 45_000 });
  }
  clearOwnerTurn(holder: string): void { this.ownerTurns.delete(holder); }
  private currentOwnerTurn(leaseId?: string): string | undefined {
    for (const [holder, turn] of this.ownerTurns) {
      if (turn.until <= this.now()) { this.ownerTurns.delete(holder); continue; }
      if (leaseId === undefined || turn.blockers.has(leaseId)) return turn.purpose;
    }
    return undefined;
  }
  /** Recheck the owner's mode before another generation of the SAME admitted
   * workload. Retain its reservation; resident weights are not a new allocation. */
  async continueLease(id: string): Promise<{allowed:boolean;reason?:string}> {
    const lease=this.leases.get(id); if (!lease || lease.state!=="active") return {allowed:false,reason:"Резерв уже не активен; требуется новая аренда."};
    const [mode,activity,telemetry]=await Promise.all([this.deps.mode(),this.activityFor(lease),this.deps.telemetry()]);
    if (lease.origin==="agent" && lease.class==="heavy") {
      const ownerTurn = this.currentOwnerTurn(lease.id);
      if (ownerTurn) return {allowed:false,reason:"Безопасная граница этапа: уступаю прямому поручению владельца «" + ownerTurn + "». Текущая работа не прерывается."};
      if (!mode.limits.heavy) return {allowed:false,reason:`Режим «${mode.label}»: следующая генерация ждёт.`};
      // Same rule as acquire: measured load decides, an idle open app does not.
      if (activity && (activity.confidence==="measured" ? activity.busy : mode.mode!=="free")) return {allowed:false,reason:`Компьютер занят: ${activity.reasons.join(" ")}`};
      if (telemetry.gpu && telemetry.gpu.freeMiB<mode.limits.reserveVramMiB) return {allowed:false,reason:"Следующая генерация ждёт восстановления резерва VRAM владельца."};
      if (telemetry.memory.freeMiB<mode.limits.reserveRamMiB) return {allowed:false,reason:"Следующая генерация ждёт восстановления резерва RAM владельца."};
    }
    this.heartbeat(id); return {allowed:true};
  }
  recentHeavyRuntime(): string | undefined {
    return this.lastHeavyRuntime && this.now() - this.lastHeavyRuntime.releasedAt < 120_000 ? this.lastHeavyRuntime.runtimeId : undefined;
  }

  profileKey(request: Pick<ResourceRequest, "runtimeId" | "modelId" | "contextTokens">): string | undefined {
    if (!request.runtimeId) return undefined;
    const context = request.contextTokens ?? 0;
    const bucket = context <= 8192 ? "ctx8k" : context <= 32768 ? "ctx32k" : "ctx128k";
    const revision = this.deps.runtimeProfileRevision?.(request.runtimeId);
    return [request.runtimeId, request.modelId ?? "*", bucket, ...(revision ? [revision] : [])].join("|");
  }

  /** VRAM estimate: measured peak (+15 %) beats the declared requirement, which beats a default. Never a guarantee. */
  estimate(request: ResourceRequest, residentRamMiB = 0): { vramMiB: number; ramMiB: number; source: Lease["estimateSource"]; profileKey?: string } {
    const key = this.profileKey(request);
    const measured = key ? this.profiles.get(key) : undefined;
    const declared = request.runtimeId ? this.deps.declaredVramMiB?.(request.runtimeId) : undefined;
    const guarded = Boolean(request.runtimeId && this.deps.guardedRamBudget?.(request.runtimeId));
    const ramBudget = Math.max(0, request.ramMiB ?? 0, guarded && request.runtimeId ? this.deps.declaredRamMiB?.(request.runtimeId) ?? 0 : 0);
    const guardedBudget = Math.max(1024, ramBudget - Math.max(0, residentRamMiB));
    if (request.vramMiB !== undefined) return { vramMiB: request.vramMiB, ramMiB: guarded ? guardedBudget : ramBudget, source: "declared", profileKey: key };
    if (measured && measured.samples > 0) {
      return { vramMiB: Math.round(Math.max(measured.peakVramMiB * 1.15, declared ? declared * 0.5 : 0)), ramMiB: guarded ? guardedBudget : Math.round(Math.max(ramBudget, measured.peakRamMiB * 1.15)), source: "measured", profileKey: key };
    }
    if (declared) return { vramMiB: declared, ramMiB: guarded ? guardedBudget : ramBudget, source: "declared", profileKey: key };
    if (request.class === "heavy" && request.runtimeId) return { vramMiB: DEFAULT_HEAVY_VRAM_MiB, ramMiB: request.ramMiB ?? 0, source: "default", profileKey: key };
    return { vramMiB: 0, ramMiB: request.ramMiB ?? 0, source: "none", profileKey: key };
  }

  /** The decision acquire() would make now, without reserving anything. `as`: under a mode that is not switched on yet. */
  async preview(request: ResourceRequest, as?: EffectiveMode): Promise<Extract<Decision, { granted: false }> | { granted: true; estimate: ReturnType<ResourceDispatcher["estimate"]> }> {
    const [telemetry, mode, activity] = await Promise.all([this.deps.telemetry(), as ?? this.deps.mode(), this.activityFor(request)]);
    const admission = request.runtimeId && request.class === "heavy" ? await this.deps.runtimeAdmission?.(request.runtimeId, request.modelId).catch<RuntimeAdmission>(error => ({ allowed: false, requiresConfirmation: false, summary: String(error), blockers: [], warnings: [] })) : undefined;
    const denial = this.check(request, telemetry, mode, activity, admission);
    return denial ?? { granted: true, estimate: this.estimate(request, this.residentRam(admission, telemetry)) };
  }

  private activityFor(request: ResourceRequest): Promise<OwnerActivity | undefined> {
    if (request.class !== "heavy" || request.origin !== "agent") return Promise.resolve(undefined);
    return this.deps.ownerActivity({ heavyLeaseActive: this.list().some(lease => lease.class === "heavy"), runtimeId: request.runtimeId }).catch(() => ({ busy: true, confidence: "unknown" as const, reasons: ["Нагрузку определить нельзя."], signals: [] }));
  }

  async acquire(request: ResourceRequest): Promise<Decision> {
    const [telemetry, mode, activity] = await Promise.all([this.deps.telemetry(), this.deps.mode(), this.activityFor(request)]);
    const admission = request.runtimeId && request.class === "heavy" && this.deps.runtimeAdmission
      ? await this.deps.runtimeAdmission(request.runtimeId, request.modelId).catch<RuntimeAdmission>(error => ({ allowed: false, requiresConfirmation: false, summary: String(error instanceof Error ? error.message : error), blockers: [], warnings: [] }))
      : undefined;
    await this.expireStale();
    // Everything below is synchronous: the check and the insert cannot interleave with another caller.
    const denial = this.check(request, telemetry, mode, activity, admission);
    if (denial) return denial;
    const resident = admission && "residentVramMiB" in admission && Number.isFinite(admission.residentVramMiB) ? Math.max(0, Math.min(Number(admission.residentVramMiB), telemetry.gpu?.usedMiB ?? 0)) : 0;
    const estimate = this.estimate(request, this.residentRam(admission, telemetry));
    const at = new Date(this.now()).toISOString();
    const lease: Lease = {
      id: randomUUID(), holder: request.holder, agentId: request.agentId, purpose: request.purpose, class: request.class, origin: request.origin,
      vramMiB: Math.max(0, estimate.vramMiB - resident), residentVramMiB: resident, ramMiB: estimate.ramMiB, cpuSlots: request.cpuSlots ?? (request.class === "heavy" ? 2 : 1), diskHeavy: request.diskHeavy ?? false,
      runtimeId: request.runtimeId, modelId: request.modelId, taskId: request.taskId, profileKey: estimate.profileKey, estimateSource: estimate.source, grantedAt: at, heartbeatAt: at,
      ttlMs: request.ttlMs ?? DEFAULT_TTL_MS, state: "active",
      baselineVramMiB: telemetry.gpu?.usedMiB, baselineRamUsedMiB: telemetry.memory.usedMiB, peakVramDeltaMiB: 0, peakRamDeltaMiB: 0
    };
    this.leases.set(lease.id, lease);
    this.recordResourceEvent("acquired", lease);
    if (request.origin === "owner") this.clearOwnerTurn(request.holder);
    void this.save();
    return { granted: true, lease };
  }

  private check(request: ResourceRequest, telemetry: Telemetry, mode: EffectiveMode, activity: OwnerActivity | undefined,
    admission?: RuntimeAdmission): Extract<Decision, { granted: false }> | undefined {
    const limits = mode.limits;
    const active = this.list();
    const heavyActive = active.filter(lease => lease.class === "heavy");
    if (request.class === "heavy") {
      const ownerTurn = request.origin === "agent" ? this.currentOwnerTurn() : undefined;
      if (ownerTurn) return { granted: false, waitFor: "resources", reason: "Приоритет прямого поручения владельца: " + ownerTurn };
      if (!limits.heavy && request.origin === "agent") return { granted: false, waitFor: "window", reason: `Режим «${mode.label}»: тяжёлые фоновые задачи ждут (${mode.reason}).` };
      // Load decides, not an open window: an idle Blender does not block, a render or a busy GPU does — also at night.
      if (activity && (activity.confidence === "measured" ? activity.busy : mode.mode !== "free")) {
        return { granted: false, waitFor: "window", reason: `${mode.mode === "free" ? "Окно «Компьютер свободен», но компьютер занят" : "Компьютер занят"}: ${activity.reasons.join(" ")}` };
      }
      if (heavyActive.length >= Math.max(limits.maxHeavy, request.origin === "owner" ? 1 : 0)) {
        return { granted: false, waitFor: "resources", reason: `Тяжёлый слот занят: ${heavyActive.map(lease => lease.purpose + " (" + lease.agentId + "; " + lease.holder + ")").join(", ")}.` };
      }
      if (request.runtimeId && heavyActive.some(lease => lease.runtimeId === request.runtimeId)) {
        return { granted: false, waitFor: "resources", reason: `Рантайм ${request.runtimeId} уже занят другой задачей.` };
      }
      if (admission && (!admission.allowed || admission.requiresConfirmation && (request.origin === "agent" || request.requiresExplicitRuntimeConfirmation))) {
        return { granted: false, waitFor: "resources", reason: admission.summary };
      }
    } else if (request.origin === "agent" && active.filter(lease => lease.class === "light" && lease.origin === "agent").length >= limits.maxLight) {
      return { granted: false, waitFor: "resources", reason: `Лимит лёгких фоновых задач в режиме «${mode.label}»: ${limits.maxLight}.` };
    }
    const estimate = this.estimate(request, this.residentRam(admission, telemetry));
    if (estimate.vramMiB > 0) {
      if (!telemetry.gpu) return { granted: false, waitFor: "resources", reason: "Телеметрия GPU недоступна: выделить видеопамять безопасно нельзя." };
      const reserve = request.origin === "owner" ? 0 : Math.min(limits.reserveVramMiB, telemetry.gpu.totalMiB);
      const free = telemetry.gpu.totalMiB - telemetry.gpu.usedMiB - this.outstandingVram(telemetry) - reserve;
      const resident = Number.isFinite(admission?.residentVramMiB) ? Math.max(0, Math.min(admission!.residentVramMiB!, telemetry.gpu.usedMiB)) : 0;
      if (Math.max(0, estimate.vramMiB - resident) > free) {
        return { granted: false, waitFor: request.origin === "agent" && limits.reserveVramMiB >= telemetry.gpu.totalMiB ? "window" : "resources",
          reason: `Нужно ещё ~${gib(Math.max(0, estimate.vramMiB - resident))} VRAM (${estimateLabel(estimate.source)}${resident ? `; ${gib(resident)} уже занято этой моделью` : ""}), доступно ${gib(Math.max(0, free))} с учётом резерва ${gib(reserve)} и чужих резервов.` };
      }
    }
    if (estimate.ramMiB > 0) {
      // The full owner reserve guards against heavy work; light work (a CLI, a test run) only keeps the critical floor.
      const reserve = request.origin === "owner" ? 0 : request.class === "heavy" ? limits.reserveRamMiB : Math.min(limits.reserveRamMiB, LIGHT_RAM_FLOOR_MiB);
      const free = telemetry.memory.freeMiB - this.outstandingRam(telemetry) - reserve;
      if (estimate.ramMiB > free) return { granted: false, waitFor: "resources", reason: `Нужно ~${gib(estimate.ramMiB)} RAM, доступно ${gib(Math.max(0, free))} с учётом резерва ${gib(reserve)}.` };
    }
    const slots = request.cpuSlots ?? (request.class === "heavy" ? 2 : 1);
    const cpuBudget = Math.max(1, Math.floor(telemetry.cpuCount * (1 - (request.origin === "owner" ? 0 : limits.reserveCpuPercent / 100))));
    const used = active.reduce((sum, lease) => sum + lease.cpuSlots, 0);
    if (used + slots > cpuBudget) return { granted: false, waitFor: "resources", reason: `CPU: занято ${used} из ${cpuBudget} разрешённых потоков.` };
    if (request.diskHeavy && active.some(lease => lease.diskHeavy)) return { granted: false, waitFor: "resources", reason: "Тяжёлая работа с диском уже идёт." };
    return undefined;
  }

  /** Resident RAM must come from the verified owned process, never a whole-system peak. */
  private residentRam(admission: RuntimeAdmission | undefined, telemetry: Telemetry): number {
    const residentRamMiB = admission?.residentRamMiB;
    return typeof residentRamMiB === "number" && Number.isFinite(residentRamMiB)
      ? Math.min(telemetry.memory.usedMiB, Math.max(0, residentRamMiB))
      : 0;
  }

  /** VRAM promised to leases but not yet visible in the measured usage. */
  private outstandingVram(telemetry: Telemetry): number {
    return this.list().reduce((sum, lease) => {
      const seen = telemetry.gpu && lease.baselineVramMiB !== undefined ? Math.max(0, telemetry.gpu.usedMiB - lease.baselineVramMiB) : 0;
      return sum + Math.max(0, lease.vramMiB - seen);
    }, 0);
  }

  private outstandingRam(telemetry: Telemetry): number {
    return this.list().reduce((sum, lease) => {
      const seen = lease.baselineRamUsedMiB !== undefined ? Math.max(0, telemetry.memory.usedMiB - lease.baselineRamUsedMiB) : 0;
      return sum + Math.max(0, lease.ramMiB - seen);
    }, 0);
  }

  heartbeat(id: string): boolean {
    const lease = this.leases.get(id);
    if (!lease) return false;
    lease.heartbeatAt = new Date(this.now()).toISOString();
    lease.state = "active";
    return true;
  }

  /** Records measured peaks while a lease is active; called by the telemetry sampler. */
  observe(telemetry: Telemetry): void {
    for (const lease of this.leases.values()) {
      if (telemetry.gpu && lease.baselineVramMiB !== undefined) lease.peakVramDeltaMiB = Math.max(lease.peakVramDeltaMiB, telemetry.gpu.usedMiB - lease.baselineVramMiB);
      if (lease.baselineRamUsedMiB !== undefined) lease.peakRamDeltaMiB = Math.max(lease.peakRamDeltaMiB, telemetry.memory.usedMiB - lease.baselineRamUsedMiB);
    }
  }

  release(id: string, options: { measured?: boolean } = {}): Lease | undefined {
    const lease = this.leases.get(id);
    if (!lease) return undefined;
    this.leases.delete(id);
    this.recordResourceEvent("released", lease);
    if (lease.class === "heavy" && lease.runtimeId) this.lastHeavyRuntime = { runtimeId: lease.runtimeId, releasedAt: this.now() };
    if (options.measured !== false && lease.profileKey && lease.peakVramDeltaMiB > 256) {
      const previous = this.profiles.get(lease.profileKey);
      this.profiles.set(lease.profileKey, {
        key: lease.profileKey,
        samples: (previous?.samples ?? 0) + 1,
        // The newest measurement dominates, but one light run cannot erase a known heavy peak.
        peakVramMiB: Math.round(previous ? Math.max(lease.peakVramDeltaMiB + (lease.residentVramMiB ?? 0), previous.peakVramMiB * 0.7 + lease.peakVramDeltaMiB * 0.3) : lease.peakVramDeltaMiB + (lease.residentVramMiB ?? 0)),
        peakRamMiB: Math.round(Math.max(lease.peakRamDeltaMiB, previous?.peakRamMiB ?? 0)),
        lastObservedAt: new Date(this.now()).toISOString()
      });
    }
    void this.save();
    return lease;
  }

  releaseHolder(holder: string): number {
    let released = 0;
    for (const lease of this.list()) if (lease.holder === holder) { this.release(lease.id); released += 1; }
    return released;
  }

  /** A lease past its TTL is not freed until its holder is confirmed gone. */
  async expireStale(): Promise<void> {
    const now = this.now();
    for (const lease of this.list()) {
      if (now - Date.parse(lease.heartbeatAt) <= lease.ttlMs && lease.state === "active") continue;
      lease.state = "expired_unverified";
      const alive = await (this.deps.stillActive?.(lease) ?? Promise.resolve(true)).catch(() => true);
      if (alive) { lease.heartbeatAt = new Date(now).toISOString(); continue; }
      this.release(lease.id, { measured: false });
    }
  }

  private async save(): Promise<void> {
    await this.deps.persist?.({ leases: this.list(), profiles: this.listProfiles() }).catch(() => undefined);
  }
}

export function defaultCpuCount(): number { return Math.max(1, cpus().length); }

function gib(mib: number): string { return `${(mib / 1024).toFixed(1)} ГБ`; }
function estimateLabel(source: Lease["estimateSource"]): string {
  return source === "measured" ? "по измерениям" : source === "declared" ? "заявлено" : source === "default" ? "оценка по умолчанию" : "без GPU";
}
