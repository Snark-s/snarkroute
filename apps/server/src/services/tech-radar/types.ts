export type EvidenceLevel = "declared" | "documented" | "local_test";
export type Recommendation = "skip" | "watch" | "test" | "implement";
export type Decision = "skip" | "watch" | "test" | "review_integration";
export type Source = { id: string; url: string; title: string; kind: "metadata" | "readme" | "document" | "manifest" | "issues" | "releases" | "tree"; text: string };
export type Citation = { sourceId: string; quote: string };
export type Finding = { text: string; kind: "fact" | "claim" | "inference" | "unknown"; citations: Citation[] };
export type Capability = { id: string; name: string; finding: Finding; evidence: EvidenceLevel };
export type InventoryTool = { id: string; name: string; capabilityIds: string[]; evidence: EvidenceLevel; source: string; availability: "unverified"; upstreamUrl?: string };
export type Snapshot = {
  canonicalUrl: string; name: string; description: string; branch: string; version: string | null;
  updatedAt: string | null; archived: boolean; license: string | null; sources: Source[]; warnings: string[]; fetchedAt: string;
};
export type Analysis = {
  description: Finding; capabilities: Capability[]; requirements: Finding[]; integration: Finding[];
  licensing: Finding[]; risks: Finding[]; maturity: Finding[]; practicalValue: Finding; superiority: Finding;
  suggestedStatus: Recommendation; rationale: Finding;
  testPlan: { goal: string; steps: string[]; success: string[]; resources: string[]; risks: string[]; cleanup: string[] };
};
export type AnalysisResult = { analysis: Analysis; model: { provider: string; model: string; requested?: string; effort?: string; providerCost: number; baseCost: number }; warnings?: string[] };
export type Comparison = { capabilityId: string; name: string; newToCatalog: boolean; overlaps: Array<{ id: string; name: string; evidence: EvidenceLevel; source: string; local: boolean }> };
export type UpstreamCheck = {toolId:string; name:string; url:string; version:string|null; checkedAt:string; status:"supported"|"announced"|"discussed"|"unknown"; evidence:Array<{url:string;quote:string;title:string}>; error?:string};
export type Research = {
  id: string; completedAt: string; snapshot: Snapshot; analysis: Analysis; comparison: Comparison[];
  recommendation: { status: Recommendation; reason: string }; changes: string[]; upstream?: UpstreamCheck[];
  model: { provider: string; model: string; requested?: string; effort?: string; providerCost: number; baseCost: number };
};
export type Job = { id: string; projectId: string; status: "queued" | "fetching" | "analysing" | "completed" | "failed"; createdAt: string; updatedAt: string; error?: string; snapshot?: Snapshot;
  /** A queued job that may not run before `until`: quota of the analysing subscription, a network failure, GitHub limits. */
  waiting?: { reason: string; until: string }; retries?: number;
  /** Order of the queue: a higher priority is taken first, equal priorities keep the arrival order (0 = as before). */
  priority?: number; priorityNote?: string };
export type ReviewEntry = { projectId: string; action: "keep" | "archive" | "synthesis" | "uncertain"; reason: string; relatedIds: string[]; proposal: string };
export type CatalogReview = { id: string; status: "queued" | "running" | "completed" | "failed" | "applied"; createdAt: string; updatedAt: string; waiting?: { reason: string; until: string }; error?: string; entries?: ReviewEntry[]; model?: string; fingerprint?: string };
export type Project = {
  reviewArchive?: { reviewId: string; at: string; reason: string };
  id: string; sourceType: "github"; sourceKey: string; canonicalUrl: string; name: string; createdAt: string;
  research: Research[]; decisions: Array<{ status: Decision; note: string; at: string }>;
  watch: { enabled: boolean; intervalDays: number; lastQueuedAt?: string; configuredByOwner?: boolean };
  notification?: { at: string; changes: string[]; seen: boolean };
  /** Where the link came from (owner, Telegram channel, agent); deduplicated by source key, newest last. */
  mentions?: Array<{ source: string; at: string; note?: string }>;
  /** The integration task prepared from this research in the shared queue (D-28: waits for the owner's dispatch). */
  handoff?: { taskId: string; researchId: string; at: string };
  /** The test task the owner's «Испытать» put into the shared queue (prepared, the owner dispatches it). */
  testHandoff?: { taskId: string; researchId: string; at: string };
};
export type RadarChoice = { provider: "codex-subscription" | "claude-subscription" | "gemini-free"; model: string; effort?: string; updatedAt: string };
export type Catalog = { schemaVersion: 1; review?: CatalogReview; projects: Project[]; jobs: Job[]; inventory: InventoryTool[]; telegram?: import("./telegram").TelegramSource[]; groupMigrationV1?: boolean;
  /** Messages waiting for White Rabbit, his last run and the tools he picked (owner, 09.12.2026). */
  rabbitPending?: import("./rabbit").RabbitMessage[];
  /** Owner's choice of the analysis model (09.12.2026); absent = old order: Codex default, then Claude. */
  analysisChoice?: RadarChoice; rabbit?: import("./rabbit").RabbitState; rabbitFindings?: import("./rabbit").RabbitFinding[] };
export type CapabilityEntry = { id: string; name: string; providers: Array<{ id: string; name: string; local: boolean; evidence: EvidenceLevel; source: string }> };
