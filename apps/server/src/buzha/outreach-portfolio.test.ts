import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOutreachPortfolio, readOutreachPortfolio, workOfferProblem } from "./outreach-portfolio";
import { createPartnerOutreach } from "./partner-outreach";
import { createOutreachBridge } from "./outreach-bridge";

const library = { libraries_version: 1, entries: [
  { id: "work-lullaby", category: "works", title: "Lullaby", text: "A full-dome music film for planetarium, also created as a VR version.", tags: ["DOME CINEMA"], url: "https://kozintcev.art/works/lullaby/" },
  { id: "work-expo", category: "works", title: "Mapping to EXPO 2025 in Osaka", text: "Glass Horizons was presented at World Expo 2025 Osaka as part of the international video mapping program.", tags: ["PROJECTION MAPPING"], url: "https://kozintcev.art/works/mapping-to-expo-2025-in-osaka/",
    case: { task: "Мэппинг для международной программы EXPO", result: "Показ в программе World Expo 2025", competencies: ["архитектурный мэппинг"], audiences: ["организаторы фестивалей света"], extra: "x" } },
  { id: "work-monster", category: "works", title: "Lullaby for a Monster", text: "AI film.", url: "https://kozintcev.art/works/lullaby-for-a-monster/" },
  { id: "work-space", category: "works", title: "Dreams about space", text: "Fulldome film.", url: "https://kozintcev.art/works/dreams-about-space/" },
  { id: "work-digital-step-2026", category: "works", title: "Город как игра", text: "Контент для LED-экрана «Гриб».", private: true },
  { id: "work-no-url", category: "works", title: "Без страницы", text: "Нет ссылки." },
  { id: "p1", category: "principles", title: "Автор как архитектор условий", text: "…" },
  { id: "s1", category: "solutions", title: "Развёртка экрана «Гриб»", text: "…", private: true },
] };
const achievements = { achievements_version: 1, achievements: [
  { id: "a1", title: "AI·Metaverse Festival GAMFF, Южная Корея", kind: "Гран-при", project: "Lullaby", date: "2024-06-26" },
  { id: "a2", title: "World Expo 2025 Osaka", kind: "Показ", project: "Glass Horizons", date: "2025-10-17" },
  { id: "a3", title: "«Вы единственный, кто его победили»", kind: "Отзыв организаторов", project: "Digital Step / «Город как игра» / LED-экран «Гриб»", date: "2026-12-15", visibility: "private" },
  { id: "a4", title: "Midnight Monster Club", kind: "Упоминание", project: "Не уточнено", date: "2025-12-13" },
] };

describe("partner letters use the owner's libraries", () => {
  it("keeps only public works with a page; excluded and private ones stay out; achievements and cases are attached", () => {
    const p = buildOutreachPortfolio(library, achievements, new Date("2026-12-15T12:00:00Z"));
    expect(p.works.map(w => w.title)).toEqual(["Mapping to EXPO 2025 in Osaka", "Lullaby", "Lullaby for a Monster"]);
    expect(p.works[2]).toMatchObject({ achievements: [] }); // «Lullaby» is not «Lullaby for a Monster»
    expect(p.works[2].free).toBeUndefined(); // the work with a case first
    expect(JSON.stringify(p)).not.toMatch(/Dreams about space|Город как игра|Гриб|единственный/);
    expect(p.works[1]).toMatchObject({ free: true, achievements: [{ title: "AI·Metaverse Festival GAMFF, Южная Корея", kind: "Гран-при" }] });
    expect(p.works[0].achievements.map(a => a.title)).toEqual(["World Expo 2025 Osaka"]);
    expect(p.works[0].case).toEqual({ task: "Мэппинг для международной программы EXPO", result: "Показ в программе World Expo 2025", competencies: ["архитектурный мэппинг"], audiences: ["организаторы фестивалей света"] });
    expect(p.principles).toEqual(["Автор как архитектор условий"]);
    expect(p.rules.join(" ")).toContain("Колыбельная");
  });

  it("an achievement tied to a work by id goes only to that work, with the name of the prize", () => {
    const tied = { achievements: [{ id: "x", work_id: "work-expo", title: "Fest", honor: "Best Animation", kind: "Награда", project: "Lullaby", date: "2025-12-20" }] };
    const p = buildOutreachPortfolio(library, tied);
    expect(p.works.find(w => w.id === "work-expo")!.achievements).toEqual([{ title: "Fest — Best Animation", kind: "Награда", date: "2025-12-20" }]);
    expect(p.works.find(w => w.id === "work-lullaby")!.achievements).toEqual([]);
  });

  it("reads the canonical PersonaCore files, and a broken format is an error", async () => {
    const files: Record<string, unknown> = { "owner_libraries.json": library, "achievements.json": achievements };
    const runner = { home: () => "I:/PersonaCore", script: async () => "", readText: async (path: string) => "\uFEFF" + JSON.stringify(files[path.split(/[\\/]/).pop()!]) };
    expect((await readOutreachPortfolio(runner)).works).toHaveLength(3);
    files["achievements.json"] = { broken: true };
    await expect(readOutreachPortfolio(runner)).rejects.toThrow("формат");
    await expect(readOutreachPortfolio({ ...runner, home: () => undefined })).rejects.toThrow("PersonaCore");
  });

  it("refuses an offer of an existing work, but lets a credential through", () => {
    // The real subjects of 14.12.2026, written before the owner's rule.
    expect(workOfferProblem("Lullaby – fulldome film for Satosphère programming", "")?.reason).toBe("work_offer_needs_owner");
    expect(workOfferProblem("Lullaby – fulldome film licensing for Immersive Theatres", "")?.reason).toBe("work_offer_needs_owner");
    expect(workOfferProblem("Тема", "Предлагаю показ «Колыбельной» в вашем планетарии.")?.reason).toBe("work_offer_needs_owner");
    expect(workOfferProblem("Тема", "Готов передать «Колыбельную» в ваш репертуар.")?.reason).toBe("work_offer_needs_owner");
    expect(workOfferProblem("Тема", "Мой проект «Сны о космосе» получил диплом.")?.reason).toBe("excluded_work");
    // Credentials, not offers.
    expect(workOfferProblem("Мэппинг для вашего фестиваля света", "Мой купольный фильм «Колыбельная» получил Гран-при GAMFF и вошёл в программу Dome Fest West.")).toBeUndefined();
    expect(workOfferProblem("Original fulldome work for your dome", "My film Lullaby was selected for the official programme of Dome Fest West. I would love to create a new work for your dome.")).toBeUndefined();
    expect(workOfferProblem("Концепция медиаоформления", "Для EXPO 2025 в Осаке я сделал мэппинг Glass Horizons; хочу предложить концепцию нового шоу для вашей площадки.")).toBeUndefined();
  });

  it("outreach_send refuses such a letter before any reservation or Gmail call", async () => {
    const reserved: string[] = [];
    const gmail = new Proxy({}, { get: () => async () => { throw new Error("gmail must not be called"); } });
    const outreach = createPartnerOutreach({ gmail: gmail as never, ledgerFile: join(mkdtempSync(join(tmpdir(), "outreach-offer-")), "a.json"), now: () => new Date("2026-12-14T09:00:00Z"), mode: () => "scheduled" });
    const text = "Hello! My name is Sergey Kozintsev, I am an independent media artist. I would like to propose a screening of my fulldome film Lullaby, which won the Grand Prix at GAMFF in Korea and the Sphere of Light prize at Dome Fest West, " +
      "and has been shown in planetariums in Tokyo and Dallas. It is a calm music film about memory and childhood, suitable for families and evening sessions alike. I would be glad to send a preview link and technical specifications. Portfolio: https://kozintcev.art/ Best regards, Sergey Kozintsev";
    await expect(outreach.send({ to: "info@dome.example", subject: "A fulldome film for your audience", text }, async key => { reserved.push(key); return true; }, { executor: "chatgpt_bridge" }))
      .rejects.toThrow("work_offer_needs_owner");
    expect(reserved).toEqual([]);
  });

  it("the portfolio comes with ChatGPT's day, and its failure does not break the day", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outreach-portfolio-bridge-"));
    const base = { status: async () => ({ remainingToday: 3 }), examples: async () => ({ letters: [] }), journal: async () => ({ attemptsToday: [], remainingToday: 3 }), history: async () => ({}), send: async () => ({}) };
    const make = (portfolio: () => Promise<unknown>) => createOutreachBridge({ tasks: () => [], now: () => new Date("2026-12-15T09:00:00Z"), stateFile: join(dir, Math.random() + ".json"), reportDir: dir, cancel: async () => {}, outreach: () => ({ ...base, portfolio }) as never });
    const claim = await make(async () => buildOutreachPortfolio(library, achievements)).claim("mcp:snarkbridge-chatgpt");
    expect((claim as { portfolio?: { works: unknown[] } }).portfolio?.works).toHaveLength(3);
    expect(claim.instructions).toContain("только из portfolio, который вернул outreach_claim");
    expect(claim.instructions).not.toContain("outreach_portfolio {}");
    const broken = createPartnerOutreach({ gmail: {} as never, portfolio: async () => { throw new Error("I: не подключён"); } });
    expect(await broken.portfolio()).toMatchObject({ available: false, reason: "I: не подключён" });
  });
});
