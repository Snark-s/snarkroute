import { describe, expect, it } from "vitest";
import { techRadarStatus, type TechRadarHealth } from "./TechRadarCard";

const base: TechRadarHealth = { state: "idle", active: null, queued: 0, waiting: null, completed24h: 0, failed24h: 0, lastFailure: null, lastCompletedAt: null, unseenChanges: 0 };

describe("Tech Radar tile shows real work, not a running process", () => {
  it("working, waiting, failing and idle are different words", () => {
    expect(techRadarStatus({ ...base, state: "working", queued: 1, active: { project: "studio", status: "analysing", since: "" } }, "")).toMatchObject({ text: "исследует: studio", tone: "on" });
    expect(techRadarStatus({ ...base, state: "waiting", queued: 1, waiting: { project: "studio", reason: "квота исчерпана", until: "2026-12-09T11:00:00Z", count: 1 } }, "")).toMatchObject({ tone: "wait", title: expect.stringContaining("квота исчерпана") });
    expect(techRadarStatus({ ...base, state: "attention", failed24h: 1, lastFailure: { project: "studio", error: "fetch failed", at: "" } }, "")).toMatchObject({ text: "ошибка: studio", tone: "bad" });
    expect(techRadarStatus(base, "")).toMatchObject({ text: "ждёт ссылок", tone: "off" });
  });
  it("Telegram sources: listening, and a broken source is visible", () => {
    const source = { id: "tg_channel_cgevent", handle: "cgevent", kind: "channel" as const, title: "Метаверсище и ИИще", enabled: true, lastCheckedAt: "2026-12-09T11:00:00Z", lastOkAt: "2026-12-09T11:00:00Z", lastError: null, stats: { messages: 3, links: 5, github: 2, other: 3 } };
    expect(techRadarStatus({ ...base, telegram: [source] }, "")).toMatchObject({ text: "слушает Telegram: 1", tone: "off", title: expect.stringContaining("Метаверсище и ИИще: проверен") });
    expect(techRadarStatus({ ...base, telegram: [{ ...source, lastError: "Сеть: Telegram не ответил" }] }, "")).toMatchObject({ text: "Telegram: ошибка (cgevent)", tone: "bad" });
  });
  it("no answer from the server is said as such", () => {
    expect(techRadarStatus(undefined, "Failed to fetch")).toMatchObject({ text: "нет связи", tone: "bad" });
  });
});
