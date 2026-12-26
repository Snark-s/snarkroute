import { describe, expect, it } from "vitest";
import { boardAnswers, boardSections, viewOf, type TaskView } from "./taskGuide";
import type { QueueTask } from "./tasksModel";

const view = (status: TaskView["status"], extra: Partial<TaskView> = {}): TaskView => ({ status, label: status, reason: "причина", next: "дальше", needsOwner: false, automatic: false, action: { kind: "none", label: "" }, stage: "", ...extra });
const task = (id: string, v?: TaskView, extra: Partial<QueueTask> = {}): QueueTask => ({ id, title: id, agentId: "owner", updatedAt: "2026-12-22T08:00:00Z", state: "paused", spec: { dispatch: "manual" }, reason: "", ...(v ? { view: v } : {}), ...extra });

describe("tasks page answers", () => {
  it("puts every open task in one place only", () => {
    const run = task("run", view("running")), ask = task("ask", view("decision", { needsOwner: true })), bad = task("bad", view("failed", { needsOwner: true })), idle = task("idle", view("paused", { needsOwner: true })), queued = task("queued", view("queued")), review = task("review", view("decision", { needsOwner: true }));
    const { main, decisions } = boardSections([idle, run, ask, bad, queued, review, run], [queued], [review]);
    expect(main.map(item => item.id)).toEqual(["idle", "run"]);
    expect(decisions.map(item => item.id)).toEqual(["ask", "bad"]);
  });
  it("shows never started tasks first and keeps interrupted ones below the running", () => {
    const attempts = [{}] as unknown as QueueTask["attempts"];
    const { main } = boardSections([task("stopped", view("paused"), { attempts }), task("sending", view("queued"), { attempts }), task("run", view("running"), { attempts }), task("fresh", view("paused"))], [], []);
    expect(main.map(item => item.id)).toEqual(["fresh", "run", "sending", "stopped"]);
  });
  it("answers the four questions", () => {
    const answer = boardAnswers({ complete: true, main: [task("Отчёт", view("running", { label: "Выполняется" }))], queue: [task("Вторая", view("queued", { reason: "исполнитель занят: 1 из 1" })), task("Третья", view("queued", { reason: "Лимит 5 часов исчерпан до 14:00" }))], decisions: 0 });
    expect(answer.running).toBe("Выполняется: Отчёт"); expect(answer.next).toBe("Вторая и ещё 1");
    expect(answer.blocking).toContain("Третья: Лимит 5 часов"); expect(answer.owner).toBe("Ничего. Система продолжит сама.");
  });
  it("does not promise to continue when nothing will continue", () => {
    expect(boardAnswers({ complete: true, main: [task("idle", view("paused"))], queue: [], decisions: 0 }).owner).not.toContain("продолжит сама");
    expect(boardAnswers({ complete: false, main: [], queue: [], decisions: 0 }).owner).toContain("не полностью");
    expect(boardAnswers({ complete: true, main: [], queue: [], decisions: 2, firstDecision: "Радар" }).owner).toContain("Радар");
  });
  it("promises nothing without the server's verdict", () => {
    expect(viewOf(task("old", undefined, { state: "queued" }))).toMatchObject({ status: "queued", automatic: false, needsOwner: false });
  });
});
