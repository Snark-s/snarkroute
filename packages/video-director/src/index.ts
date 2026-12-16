import { z } from "zod";

export const DIRECTOR_PLAN_VERSION = "video-director.plan.v1" as const;
const finite = z.number().finite();

export const VideoDirectorPlanSchema = z.object({
  version: z.literal(DIRECTOR_PLAN_VERSION), language: z.literal("ru"), id: z.string().min(1),
  brief: z.string().min(1), deliverable: z.object({ aspect: z.string().min(1), fps: finite.positive(), durationSeconds: finite.positive(), projection: z.string().min(1), mapping: z.string().min(1), width: z.number().int().positive().optional(), height: z.number().int().positive().optional(), safeAreas: z.record(finite).optional() }),
  continuityBible: z.object({ subject: z.string(), environment: z.string(), style: z.string(), invariants: z.array(z.string()) }),
  shots: z.array(z.object({ id: z.string().regex(/^shot-[a-z0-9-]+$/), frameStart: z.number().int().nonnegative(), frameEnd: z.number().int().nonnegative(), camera: z.object({ framing: z.string(), lens: z.string(), trajectory: z.string() }), subjectAction: z.string(), lighting: z.string(), style: z.string(), referenceRoles: z.record(z.array(z.string())), startConstraints: z.array(z.string()), endConstraints: z.array(z.string()), negative: z.array(z.string()), qualityChecks: z.array(z.string()), adapter: z.string().min(1) })).min(1),
  provenance: z.object({ createdAt: z.string(), source: z.string(), notes: z.array(z.string()) }),
  budget: z.object({ maxCredits: finite.nonnegative(), currency: z.string(), maxWallTimeSeconds: finite.nonnegative(), maxVramMiB: finite.nonnegative(), maxRamMiB: finite.nonnegative(), manualApprovalRequired: z.boolean() })
});
export type VideoDirectorPlan = z.infer<typeof VideoDirectorPlanSchema>;

export type TimelineIssue = { type: "gap" | "overlap" | "invalid-range" | "fps-mismatch"; shotId?: string; frames?: number; message: string };
export function validateTimeline(plan: VideoDirectorPlan): TimelineIssue[] {
  const issues: TimelineIssue[] = [];
  const expectedLast = Math.round(plan.deliverable.durationSeconds * plan.deliverable.fps) - 1;
  const sorted = [...plan.shots].sort((a, b) => a.frameStart - b.frameStart);
  for (const shot of sorted) {
    if (shot.frameEnd < shot.frameStart) issues.push({ type: "invalid-range", shotId: shot.id, message: "frameEnd must be >= frameStart" });
    if (shot.frameEnd > expectedLast) issues.push({ type: "invalid-range", shotId: shot.id, message: `shot exceeds deliverable end ${expectedLast}` });
  }
  for (let i = 1; i < sorted.length; i++) {
    const delta = sorted[i].frameStart - sorted[i - 1].frameEnd - 1;
    if (delta > 0) issues.push({ type: "gap", shotId: sorted[i].id, frames: delta, message: `gap of ${delta} frames before ${sorted[i].id}` });
    if (delta < 0) issues.push({ type: "overlap", shotId: sorted[i].id, frames: -delta, message: `overlap of ${-delta} frames at ${sorted[i].id}` });
  }
  if (sorted.length && sorted[0].frameStart !== 0) issues.push({ type: "gap", shotId: sorted[0].id, frames: sorted[0].frameStart, message: "timeline does not start at frame 0" });
  if (sorted.length && sorted[sorted.length - 1].frameEnd !== expectedLast) issues.push({ type: "gap", shotId: sorted[sorted.length - 1].id, frames: expectedLast - sorted[sorted.length - 1].frameEnd, message: "timeline does not end at deliverable duration" });
  return issues;
}

export type ModelCapabilities = { provider: string; model: string; revision?: string; capabilities: string[]; limits?: Record<string, number | string>; parameters?: Record<string, boolean>; availability: "available" | "unavailable" | "unknown"; pricing: { status: "known" | "unknown"; currency?: string; unit?: string; source?: string } };
export type CompiledShotPrompt = { shotId: string; provider: string; model: string; prompt: string; parameters: Record<string, unknown>; unsupported: string[]; warnings: string[] };

export function compileShotPrompt(plan: VideoDirectorPlan, shot: VideoDirectorPlan["shots"][number], model: ModelCapabilities): CompiledShotPrompt {
  const unsupported: string[] = [], warnings: string[] = [];
  const wants = ["startFrame", "endFrame", "cameraControl", "reference", "tail", "refine"];
  const parameters: Record<string, unknown> = { durationSeconds: (shot.frameEnd - shot.frameStart + 1) / plan.deliverable.fps, fps: plan.deliverable.fps, aspect: plan.deliverable.aspect };
  for (const item of wants) if (!model.capabilities.includes(item)) unsupported.push(item);
  if (model.availability !== "available") warnings.push(`model availability is ${model.availability}`);
  if (model.pricing.status !== "known") warnings.push("cost is unknown; paid execution must be blocked");
  const prompt = [plan.brief, `Shot ${shot.id}: ${shot.subjectAction}`, `camera: ${shot.camera.framing}; lens: ${shot.camera.lens}; trajectory: ${shot.camera.trajectory}`, `lighting: ${shot.lighting}`, `style: ${shot.style}`, `continuity: ${plan.continuityBible.invariants.join(", ")}`, `avoid: ${shot.negative.join(", ")}`].join("\n");
  return { shotId: shot.id, provider: model.provider, model: model.model, prompt, parameters, unsupported, warnings };
}

export type CostEstimate = { provider: string; currency: string; credits: number | null; wallTimeSeconds: number | null; vramMiB: number | null; ramMiB: number | null; uncertainty: "low" | "medium" | "high"; source: string };
export type Reservation = CostEstimate & { id: string; projectId: string; shotId?: string; state: "reserved" | "released" | "consumed"; idempotencyKey: string };
export class ResourceController {
  private readonly reservations = new Map<string, Reservation>();
  constructor(private readonly limits: { credits: number; wallTimeSeconds: number; vramMiB: number; ramMiB: number }) {}
  reserve(input: Omit<Reservation, "id" | "state">): Reservation {
    const existing = [...this.reservations.values()].find(r => r.idempotencyKey === input.idempotencyKey && r.state === "reserved");
    if (existing) return existing;
    if (input.credits === null || input.uncertainty === "high") throw new Error("RESOURCE_BLOCKED_UNKNOWN_COST");
    const active = [...this.reservations.values()].filter(r => r.state === "reserved");
    const sum = (key: "credits" | "wallTimeSeconds" | "vramMiB" | "ramMiB") => active.reduce((n, r) => n + (r[key] ?? 0), 0) + (input[key] ?? 0);
    if (sum("credits") > this.limits.credits || sum("wallTimeSeconds") > this.limits.wallTimeSeconds || sum("vramMiB") > this.limits.vramMiB || sum("ramMiB") > this.limits.ramMiB) throw new Error("RESOURCE_BLOCKED_LIMIT");
    const reservation = { ...input, id: `reservation-${this.reservations.size + 1}`, state: "reserved" as const };
    this.reservations.set(reservation.id, reservation); return reservation;
  }
  release(id: string) { const r = this.reservations.get(id); if (!r) throw new Error("RESERVATION_NOT_FOUND"); r.state = "released"; return r; }
  consume(id: string, actual?: Partial<CostEstimate>) { const r = this.reservations.get(id); if (!r) throw new Error("RESERVATION_NOT_FOUND"); Object.assign(r, actual ?? {}); r.state = "consumed"; return r; }
  list() { return [...this.reservations.values()]; }
}

export function parsePlan(input: unknown): VideoDirectorPlan { const plan = VideoDirectorPlanSchema.parse(input); const issues = validateTimeline(plan); if (issues.length) throw new Error(issues.map(i => `${i.type}:${i.message}`).join("; ")); return plan; }
