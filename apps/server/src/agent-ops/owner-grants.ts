import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { AgentOpsStore } from "./store";
import { AgentOpsError } from "./tasks";
import type { AgentIdentity } from "./types";

/**
 * D-24: the owner's power of attorney from the chat (docs/designs/owner-grant-from-chat.md).
 * An agent asks in its MCP session; the owner approves on a channel the agent does not control (the Secretary's
 * paired Telegram chat or the Workshop owner session). The grant belongs to that MCP session, not to the client name,
 * because every MCP client shares one token and names itself. Money, rights, secrets and protections are never
 * grantable (D-02); a grant cannot issue a grant.
 */
export const GRANT_SCOPES = ["tasks.control_any", "tasks.resolve_any", "goals.manage_any"] as const;
export type GrantScope = typeof GRANT_SCOPES[number];
export const GRANT_SCOPE_LABELS: Record<GrantScope, string> = {
  "tasks.control_any": "пауза, возобновление и отмена задач других агентов",
  "tasks.resolve_any": "решение по задачам других агентов с неизвестным исходом или вопросом (без «принять без проверок»)",
  "goals.manage_any": "пауза и закрытие целей других агентов",
};
export type GrantState = "pending" | "approved" | "denied" | "expired" | "revoked";
export type OwnerGrant = {
  id: string; agentId: string; agentLabel: string; sessionHash: string; scopes: GrantScope[]; reason: string; code: string;
  state: GrantState; createdAt: string; requestExpiresAt: string; ttlMinutes: number;
  decidedAt?: string; decidedVia?: "telegram" | "workshop"; expiresAt?: string; revokedAt?: string; revokedVia?: string;
  uses: Array<{ at: string; action: string; target: string }>;
  /** Other connections of the same chat that joined with the one-time secret (28.11.2026: the desktop app keeps two). */
  attachHash?: string; joined?: Array<{ sessionHash: string; agentId: string; at: string }>;
};
export type OwnerGrantView = Omit<OwnerGrant, "sessionHash" | "attachHash" | "joined"> & { joined: Array<{ agentId: string; at: string }> };

export const GRANT_DEFAULT_MINUTES = 60;
export const GRANT_MAX_MINUTES = 24 * 60;
export const GRANT_REQUEST_MINUTES = 15;
const MAX_REQUESTS_PER_HOUR = 3;
const MAX_USES = 200;
const MAX_KEPT = 200;
/** The asking session plus at most two more connections of the same chat. */
const MAX_SESSIONS = 3;

export type OwnerReply = { kind: "decide"; approve: boolean; code: string } | { kind: "revoke_all" };

/** The owner's Telegram answers: «да 4821», «нет 4821», «отозвать». Anything else is an ordinary goal. */
export function parseOwnerReply(text: string): OwnerReply | undefined {
  const value = text.trim().toLowerCase().replace(/ё/g, "е");
  const decide = /^(да|yes|разрешаю|нет|no|отказ)[\s,.:!]+(\d{4})[.!]?$/.exec(value);
  if (decide) return { kind: "decide", approve: ["да", "yes", "разрешаю"].includes(decide[1]), code: decide[2] };
  if (/^(отозвать|отзови)( все| доверенности| доверенность)?[.!]?$/.test(value)) return { kind: "revoke_all" };
  return undefined;
}

const hash = (secret: string) => createHash("sha256").update(`owner-grant:${secret}`).digest("hex");

export class OwnerGrantService {
  private grants: OwnerGrant[] = [];
  private loaded = false;

  constructor(private readonly deps: { store: AgentOpsStore; now?: () => number; onRequest?: (grant: OwnerGrantView) => void; onDecided?: (grant: OwnerGrantView) => void }) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private iso(at = this.now()): string { return new Date(at).toISOString(); }

  async init(): Promise<void> {
    if (this.loaded) return;
    const saved = await this.deps.store.readState<{ grants?: OwnerGrant[] }>("owner-grants", {});
    this.grants = Array.isArray(saved.grants) ? saved.grants : [];
    this.loaded = true;
  }

  private async save(): Promise<void> {
    if (this.grants.length > MAX_KEPT) this.grants = this.grants.slice(-MAX_KEPT);
    await this.deps.store.writeState("owner-grants", { grants: this.grants });
  }

  /** Lapses pending requests and approved grants whose time is over. */
  private expire(): boolean {
    const now = this.now();
    let changed = false;
    for (const grant of this.grants) {
      if (grant.state === "pending" && Date.parse(grant.requestExpiresAt) <= now) { grant.state = "expired"; changed = true; }
      if (grant.state === "approved" && grant.expiresAt && Date.parse(grant.expiresAt) <= now) { grant.state = "expired"; changed = true; }
    }
    return changed;
  }

  view(grant: OwnerGrant): OwnerGrantView {
    const { sessionHash: _session, attachHash: _attach, joined, ...rest } = grant;
    return { ...rest, uses: rest.uses.slice(-20), joined: (joined ?? []).map(item => ({ agentId: item.agentId, at: item.at })) };
  }

  /** This connection is the asking session, or one that joined with the secret, under the same name it joined with. */
  private holds(grant: OwnerGrant, agentId: string, sessionHash: string): boolean {
    return (grant.agentId === agentId && grant.sessionHash === sessionHash) || Boolean(grant.joined?.some(item => item.agentId === agentId && item.sessionHash === sessionHash));
  }

  /** A fresh one-time secret for the asking session; only its hash is kept, and only this answer carries it. */
  private issueAttachToken(grant: OwnerGrant): string {
    const token = randomBytes(32).toString("hex");
    grant.attachHash = hash(`attach:${token}`);
    return token;
  }

  list(): OwnerGrantView[] { this.expire(); return this.grants.slice().reverse().map(grant => this.view(grant)); }
  pending(): OwnerGrantView[] { this.expire(); return this.grants.filter(grant => grant.state === "pending").map(grant => this.view(grant)); }

  /** Only an MCP session may ask, and only for itself; the code ties the chat to the Telegram question. */
  async request(identity: AgentIdentity, sessionSecret: string, input: { scopes: string[]; reason: string; ttlMinutes?: number }): Promise<OwnerGrantView & { attachToken: string }> {
    await this.init();
    if (identity.kind !== "mcp") throw new AgentOpsError("GRANT_MCP_ONLY", "Доверенность выдаётся только MCP-сессии агента в чате с владельцем.", {}, 403);
    if (identity.grant) throw new AgentOpsError("GRANT_CANNOT_GRANT", "Доверенность не даёт права просить новую: попросите после её окончания.", {}, 403);
    if (!sessionSecret || sessionSecret.length < 16) throw new AgentOpsError("GRANT_NO_SESSION", "Нет MCP-сессии для доверенности.", {}, 400);
    const scopes = [...new Set(input.scopes)];
    const unknown = scopes.filter(scope => !(GRANT_SCOPES as readonly string[]).includes(scope));
    if (!scopes.length || unknown.length) throw new AgentOpsError("GRANT_BAD_SCOPE", `Доверить можно только: ${GRANT_SCOPES.join(", ")}. Деньги, права, секреты и защиты не доверяются (D-02).`, { unknown }, 400);
    const reason = String(input.reason ?? "").trim().slice(0, 500);
    if (reason.length < 3) throw new AgentOpsError("BAD_REQUEST", "Напишите, зачем нужна доверенность.", {}, 400);
    const ttlMinutes = Math.round(input.ttlMinutes ?? GRANT_DEFAULT_MINUTES);
    if (!Number.isFinite(ttlMinutes) || ttlMinutes < 5 || ttlMinutes > GRANT_MAX_MINUTES) throw new AgentOpsError("BAD_REQUEST", `Срок: от 5 минут до ${GRANT_MAX_MINUTES / 60} часов.`, {}, 400);
    if (this.expire()) await this.save();
    const sessionHash = hash(sessionSecret);
    const same = this.grants.find(grant => grant.state === "pending" && grant.sessionHash === sessionHash && grant.scopes.join() === [...scopes].sort().join());
    if (same) { const attachToken = this.issueAttachToken(same); await this.save(); return { ...this.view(same), attachToken }; }
    const hourAgo = this.now() - 3600_000;
    if (this.grants.filter(grant => grant.agentId === identity.id && Date.parse(grant.createdAt) > hourAgo).length >= MAX_REQUESTS_PER_HOUR) {
      throw new AgentOpsError("GRANT_RATE_LIMIT", `Не больше ${MAX_REQUESTS_PER_HOUR} просьб о доверенности в час.`, {}, 429);
    }
    const taken = new Set(this.grants.filter(grant => grant.state === "pending").map(grant => grant.code));
    let code = "";
    do code = String(randomInt(1000, 10000)); while (taken.has(code));
    const at = this.now();
    const grant: OwnerGrant = {
      id: `og-${this.iso(at).slice(0, 10).replace(/-/g, "")}-${randomInt(0x10000000, 0xffffffff).toString(16)}`,
      agentId: identity.id, agentLabel: identity.label, sessionHash, scopes: [...scopes].sort() as GrantScope[], reason, code,
      state: "pending", createdAt: this.iso(at), requestExpiresAt: this.iso(at + GRANT_REQUEST_MINUTES * 60_000), ttlMinutes, uses: [],
    };
    const attachToken = this.issueAttachToken(grant);
    this.grants.push(grant);
    await this.save();
    const view = this.view(grant);
    try { this.deps.onRequest?.(view); } catch { /* the question is still in the Workshop list */ }
    return { ...view, attachToken };
  }

  /**
   * The same chat on another MCP connection (28.11.2026: the desktop app keeps two, and a tool call goes to
   * whichever has the tool): the agent passes the one-time secret only the asking session received. It acts under
   * the grant only after the owner's answer and only while the grant lives; the owner sees which name used it.
   */
  withToken(identity: AgentIdentity, token: string | undefined): AgentIdentity {
    if (!token || identity.kind !== "mcp" || identity.grant) return identity;
    const given = Buffer.from(hash(`attach:${token}`)), now = this.now();
    const grant = this.grants.find(item => {
      if (item.state !== "approved" || !item.attachHash || !item.expiresAt || Date.parse(item.expiresAt) <= now) return false;
      const expected = Buffer.from(item.attachHash);
      return expected.length === given.length && timingSafeEqual(expected, given);
    });
    if (!grant) return identity;
    if (grant.agentId !== identity.id && !grant.joined?.some(item => item.agentId === identity.id)) {
      if ((grant.joined?.length ?? 0) + 1 >= MAX_SESSIONS) return identity;
      (grant.joined ??= []).push({ sessionHash: "token", agentId: identity.id, at: this.iso() });
      void this.save().catch(() => undefined);
    }
    return { ...identity, grant: { id: grant.id, scopes: [...grant.scopes] } };
  }

  /** The owner's answer. `via` is set by the caller that authenticated the owner; agents never reach this. */
  async decide(ref: { id?: string; code?: string }, approve: boolean, via: "telegram" | "workshop"): Promise<OwnerGrantView> {
    await this.init();
    this.expire();
    const grant = this.grants.find(item => item.state === "pending" && (ref.id ? item.id === ref.id : item.code === ref.code));
    if (!grant) throw new AgentOpsError("GRANT_NOT_FOUND", "Нет ждущей просьбы с таким кодом: она уже решена или истекла.", {}, 404);
    const at = this.now();
    Object.assign(grant, { state: approve ? "approved" : "denied", decidedAt: this.iso(at), decidedVia: via, ...(approve ? { expiresAt: this.iso(at + grant.ttlMinutes * 60_000) } : {}) });
    await this.save();
    const view = this.view(grant);
    try { this.deps.onDecided?.(view); } catch { /* best effort */ }
    return view;
  }

  async revoke(id: string | "all", via: string): Promise<OwnerGrantView[]> {
    await this.init();
    this.expire();
    const at = this.iso();
    const hit = this.grants.filter(grant => (id === "all" || grant.id === id) && (grant.state === "approved" || grant.state === "pending"));
    for (const grant of hit) Object.assign(grant, { state: "revoked", revokedAt: at, revokedVia: via });
    await this.save();
    return hit.map(grant => this.view(grant));
  }

  /** The live grant of this session, if any. A name alone never matches. */
  active(agentId: string, sessionSecret: string): { id: string; scopes: GrantScope[] } | undefined {
    if (!this.loaded || !sessionSecret) return undefined;
    const sessionHash = hash(sessionSecret), now = this.now();
    const live = this.grants.filter(grant => grant.state === "approved" && this.holds(grant, agentId, sessionHash) && grant.expiresAt && Date.parse(grant.expiresAt) > now);
    if (!live.length) return undefined;
    return { id: live.at(-1)!.id, scopes: [...new Set(live.flatMap(grant => grant.scopes))] };
  }

  /** The identity a tool call acts as: the same agent, plus the scopes the owner granted to this session. */
  decorate(identity: AgentIdentity, sessionSecret: string): AgentIdentity {
    if (identity.kind !== "mcp") return identity;
    const grant = this.active(identity.id, sessionSecret);
    return grant ? { ...identity, grant } : identity;
  }

  status(identity: AgentIdentity, sessionSecret: string): { active?: OwnerGrantView; pending: OwnerGrantView[]; scopes: Record<GrantScope, string> } {
    this.expire();
    const sessionHash = sessionSecret ? hash(sessionSecret) : "";
    const mine = this.grants.filter(grant => this.holds(grant, identity.id, sessionHash));
    const active = mine.filter(grant => grant.state === "approved").at(-1);
    return { active: active ? this.view(active) : undefined, pending: mine.filter(grant => grant.state === "pending").map(grant => this.view(grant)), scopes: GRANT_SCOPE_LABELS };
  }

  /** Journal of what was done under a grant; shown to the owner and in the Secretary's summary. */
  recordUse(grantId: string, action: string, target: string): void {
    const grant = this.grants.find(item => item.id === grantId);
    if (!grant) return;
    grant.uses.push({ at: this.iso(), action, target });
    if (grant.uses.length > MAX_USES) grant.uses.splice(0, grant.uses.length - MAX_USES);
    void this.save().catch(() => undefined);
  }

  usesSince(since: number): Array<{ grantId: string; agentId: string; at: string; action: string; target: string }> {
    return this.grants.flatMap(grant => grant.uses.filter(use => Date.parse(use.at) >= since).map(use => ({ grantId: grant.id, agentId: grant.agentId, ...use })));
  }
}
