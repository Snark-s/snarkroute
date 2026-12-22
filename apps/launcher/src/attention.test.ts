import { describe, expect, it } from "vitest";
import { projectAttention, readDeferrals, sameQuestions, selectAttention, type Sources } from "./attention";

const task = { id: "t-20261214-abc01234", agentId: "app:sample", updatedAt: "2026-12-14", title: "Тираж",
  reason: "Выбрать бумагу?", ownerReason: "owner_decision", projectId: "book", discussionKey: "task:1:v1" };
const sheet = { id: "4", agent: "Автор", date: "14.12", question: "Выбрать   бумагу?", note: task.id, answer: "", closed: false };
const op = { digest: "ab", client: "agent", operation: "run", at: "2026-12-14", reason: "Выбрать бумагу?", summary: "Операция" };
const inputs = (): Sources => ({
  agents: { state: "ready", value: { questions: [task], goalQuestions: [], grantRequests: [] } },
  bridge: { state: "ready", value: { pending: [op, op] } },
  sheet: { state: "ready", value: { pending: 1, questions: [sheet, { ...sheet, id: "5", answer: "Ок" }, { ...sheet, id: "6", closed: true }] } },
});
const now = 1_800_000_000_000;

describe("one owner attention projection", () => {
  it("groups only an explicit matching reference and keeps both destinations", () => {
    const view = projectAttention(inputs(), {}, now);
    expect(view.count).toBe(2);
    expect(view.rows.find(r => r.taskId === task.id)).toMatchObject({ targets: ["task:" + task.id, "sheet:4"], projectId: "book" });
    const s = inputs();
    s.agents.value!.questions.push({ ...task, id: "t-20261214-abc56789" });
    s.bridge.value!.pending.push({ ...op, digest: "cd" });
    expect(projectAttention(s, {}, now).count).toBe(4);
    for (const note of ["", task.id + " t-20261214-abc56789", task.id + "0"]) {
      s.sheet.value!.questions[0] = { ...sheet, note };
      expect(projectAttention(s, {}, now).count).toBe(5);
    }
    s.sheet.value!.questions[0] = { ...sheet, question: "Другая бумага?" };
    expect(projectAttention(s, {}, now).count).toBe(5);
  });
  it("offers one answer only for the same question with a single destination each", () => {
    const s = inputs(); s.sheet.value!.questions = []; s.sheet.value!.pending = 0;
    s.agents.value!.questions = [task, { ...task, id: "t-20261214-abc56789", reason: " выбрать  бумагу? ", discussionKey: "task:2:v1" }, { ...task, id: "t-20261214-abc56780", reason: "Выбрать краску?", discussionKey: "task:3:v1" }, { ...task, id: "t-20261214-abc56781", discussionKey: undefined }];
    s.agents.value!.grantRequests = [{ id: "og-1", agentLabel: "A", reason: "Выбрать бумагу?", requestExpiresAt: new Date(now + 60_000).toISOString() }];
    const rows = projectAttention(s, {}, now).rows;
    expect(sameQuestions(rows).map(group => group.map(row => row.discussionKey))).toEqual([["task:1:v1", "task:2:v1"]]);
    // A deferred question and one that also lives in the sheet are answered separately.
    expect(sameQuestions(rows.map(row => row.taskId === task.id ? { ...row, until: now + 1 } : row))).toEqual([]); expect(sameQuestions(rows.map(row => row.taskId === task.id ? { ...row, targets: [...row.targets, "sheet:4"] } : row))).toEqual([]);
  });
  it("quarantines a conflicting bridge digest even when the original is repeated", () => {
    const s = inputs();
    s.bridge.value!.pending = [op, { ...op, operation: "changed" }, op];
    const v = projectAttention(s, {}, now);
    expect(v.count).toBeUndefined();
    expect(v.rows.some(r => r.id.startsWith("bridge:"))).toBe(false);
  });
  it("preserves other sources but never stale or unauthorized decisions", () => {
    for (const source of ["agents", "bridge", "sheet"] as const) {
      for (const state of ["stale", "forbidden", "unauthorized", "unavailable", "error"] as const) {
        const s = inputs();
        s[source].state = state;
        const view = projectAttention(s, {}, now);
        expect(view.count).toBeUndefined();
        expect(view.rows.length).toBeGreaterThan(0);
        expect(view.rows.flatMap(r => r.targets).some(t => t.startsWith(source === "agents" ? "task:" : source + ":"))).toBe(false);
        s[source].state = "ready";
        expect(projectAttention(s, {}, now).count).toBe(2);
      }
    }
  });
  it("rejects ambiguous row numbers, inconsistent totals and partial loads", () => {
    const s = inputs();
    s.sheet.value!.questions.push({ ...sheet, answer: "old" });
    const view = projectAttention(s, {}, now);
    expect(view.count).toBeUndefined();
    expect(view.rows.flatMap(r => r.targets)).not.toContain("sheet:4");
    s.sheet.value!.questions.pop();
    s.sheet.value!.pending = 0;
    expect(projectAttention(s, {}, now).count).toBeUndefined();
    expect(projectAttention({ ...inputs(), agents: { state: "ready", value: { questions: [], incomplete: true } } }, {}, now).count).toBeUndefined();
  });
  it("defers an exact revision only, expires it and keeps urgent approvals visible", () => {
    const s = inputs();
    s.agents.value!.grantRequests!.push({ id: "grant1", agentLabel: "Автор", reason: "Права", requestExpiresAt: new Date(now + 60_000).toISOString() });
    const view = projectAttention(s, {}, now);
    expect(view.rows[0].category).toBe("urgent");
    expect(view.rows.filter(r => r.canDefer)).toHaveLength(1);
    const deferred = Object.fromEntries(view.rows.map(r => [r.version, now + 30_000]));
    const next = projectAttention(s, deferred, now);
    expect(next.count).toBe(3);
    expect(next.deferred).toBe(1);
    expect(selectAttention(next.rows, "deferred", "sheet", "БУМАГ")).toHaveLength(1);
    expect(projectAttention(s, deferred, now + 30_000).deferred).toBe(0);
    s.agents.value!.questions[0] = { ...task, discussionKey: "task:1:v2" };
    expect(projectAttention(s, deferred, now).deferred).toBe(0);
    expect(projectAttention(s, {}, now + 61_000).count).toBe(2);
    expect(readDeferrals("broken", now)).toEqual({});
    expect(readDeferrals('{"bad":"yes"}', now)).toEqual({});
  });
});
