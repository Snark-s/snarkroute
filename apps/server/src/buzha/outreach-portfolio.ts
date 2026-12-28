/**
 * The owner's portfolio for partner letters (owner, 15.12.2026: «Капитализация профессиональной репутации»).
 * Letters used a hard-coded list of projects in the prompt; now the writer gets the public part of the owner's
 * libraries in PersonaCore (D-05): works with their kozintcev.art pages, structured cases when a work has one, and the
 * public achievements attached to each work. No second registry: the canonical files are read as they are.
 *
 * Kept out, in code: private entries and private reviews (they need their authors' consent), works the owner
 * excluded from promotion, and any offer of an existing work (licence, screening, rental) — that needs the owner.
 */
import { join } from "node:path";
import { defaultPersonaRunner, type PersonaRunner } from "../mcp/persona-tools";

/** Owner, 15.12.2026: «„Сны о космосе“ не продвигать». */
export const EXCLUDED_WORKS = /Сн(?:ы|ов|ам) о космосе|Dreams about space/i;
/** Owner, 15.12.2026: «„Колыбельная“ принципиально бесплатна». Lullaby for a Monster is another film. */
export const FREE_WORKS = /Колыбельн(?!ая для монстра)|Lullaby(?! for a Monster)|Колискова/i;
/** Existing works by name, for the offer check of a letter (titles of the libraries plus their Russian names). */
export const KNOWN_WORK_TITLES = /Lullaby|Колыбельн|Колискова|Emergence|Symphosynthesis|Симфосинтез|Galactic Herald|Галактическ\S+ вестник|Star Trek of humanity|Звёздн\S+ пут\S+ человечества|City That Respond|Город,? котор\S+ отвечает|Город как игра|Wine Fairies|Night in the Hills|Ноч\S+ в [Хх]олмах|Manifestation|Glass Horizons|Dreams of trees|Сн\S+ деревьев|Emprenabl|Сн\S+ о космосе|Dreams about space/i;

export const PORTFOLIO_RULES = [
  "Проекты и награды в письме — только из этого списка; не выдумывай кейсы, роли, цифры, цены и сроки.",
  "Ссылайся на страницу работы (url) и на общее портфолио https://kozintcev.art/.",
  "Не предлагай лицензирование, продажу, показ или прокат готового произведения: это решает только Сергей (outreach_send откажет: work_offer_needs_owner). Предлагай участие Сергея художником и автором концепции в новых проектах компании.",
  "«Колыбельная» принципиально бесплатна: её награды можно назвать как достижение, но не предлагай фильм.",
  "«Колыбельная» на украинском языке: российским адресатам — только как награда, без ссылки на фильм и без предложения его посмотреть (владелец, 26.12.2026).",
  "«Сны о космосе» не упоминай.",
  "Частных отзывов здесь нет и цитировать их нельзя: публикация только с согласия автора.",
];

type LibraryEntry = { id?: unknown; category?: unknown; title?: unknown; text?: unknown; tags?: unknown; url?: unknown; private?: unknown; case?: unknown };
type Achievement = { id?: unknown; work_id?: unknown; honor?: unknown; title?: unknown; kind?: unknown; project?: unknown; date?: unknown; text?: unknown; visibility?: unknown };
export type PortfolioCase = Partial<Record<"concept" | "task" | "challenges" | "solutions" | "role" | "result", string>> & { competencies?: string[]; audiences?: string[]; sources?: string[] };
export type PortfolioWork = { id: string; title: string; url: string; summary: string; tags: string[]; achievements: { title: string; kind: string; date: string }[]; case?: PortfolioCase; free?: true };
export type OutreachPortfolio = { available: true; observedAt: string; source: string; works: PortfolioWork[]; principles: string[]; rules: string[] };

const str = (v: unknown) => typeof v === "string" ? v.trim() : "";
const strings = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map(x => x.trim()) : [];
const norm = (v: string) => v.toLowerCase().replace(/ё/g, "е").replace(/[«»"“”'’.,:;!?()\-–—]+/g, " ").replace(/\s+/g, " ").trim();
const parse = (text: string) => JSON.parse(text.replace(/^﻿/, ""));

function caseOf(value: unknown): PortfolioCase | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const out: PortfolioCase = {};
  for (const key of ["concept", "task", "challenges", "solutions", "role", "result"] as const) if (str(v[key])) out[key] = str(v[key]).slice(0, 1200);
  for (const key of ["competencies", "audiences", "sources"] as const) if (strings(v[key]).length) out[key] = strings(v[key]).slice(0, 12);
  return Object.keys(out).length ? out : undefined;
}

/** An achievement belongs to a work when its project is the work's title («Lullaby (VR)» → «Lullaby»), the start of a
 * longer title («Tokyo 2024» → «Tokyo 2024. Mapping on…»), or a name of two and more words in its description
 * («Glass Horizons»). A one-word name matches only exactly: «Lullaby» is not «Lullaby for a Monster». */
function belongs(achievement: Achievement, work: { title: string; summary: string }) {
  const title = norm(work.title), summary = norm(work.summary);
  const names = str(achievement.project).split("/").flatMap(n => [norm(n), norm(n.replace(/\([^)]*\)/g, ""))])
    .filter(n => n.length >= 4 && !/^не уточнено|название не указано/.test(n));
  return names.some(name => title === name || (name.includes(" ") && (title.startsWith(name + " ") || ` ${summary} `.includes(` ${name} `))));
}

/**
 * Public achievements of one work. achievements.json is the only place where awards are kept (owner, 28.12.2026: «один
 * источник данных»); a case never repeats them. An explicit work_id decides; without it the project's name does.
 */
export function publicAchievementsOf(work: { id: string; title: string; summary: string }, list: unknown[]): Array<{ id: string; title: string; kind: string; date: string }> {
  return (list as Achievement[]).filter(a => a && a.visibility !== "private" && str(a.title) && (str(a.work_id) ? str(a.work_id) === work.id : belongs(a, work)))
    .map(a => ({ id: str(a.id), title: str(a.honor) ? `${str(a.title)} — ${str(a.honor)}` : str(a.title), kind: str(a.kind), date: str(a.date).slice(0, 10) }));
}

export function buildOutreachPortfolio(library: unknown, achievementsFile: unknown, now = new Date()): OutreachPortfolio {
  const entries = (library as { entries?: unknown })?.entries;
  const list = (achievementsFile as { achievements?: unknown })?.achievements;
  if (!Array.isArray(entries) || !Array.isArray(list)) throw new Error("Неподдерживаемый формат библиотек PersonaCore.");
  const works: PortfolioWork[] = [];
  for (const e of entries as LibraryEntry[]) {
    if (!e || e.category !== "works" || e.private === true) continue;
    const title = str(e.title), url = str(e.url), summary = str(e.text);
    if (!title || !/^https:\/\/(www\.)?kozintcev\.art\//i.test(url) || EXCLUDED_WORKS.test(title + " " + summary)) continue;
    const work: PortfolioWork = { id: str(e.id) || url, title, url, summary: summary.slice(0, 600), tags: strings(e.tags).slice(0, 10),
      achievements: publicAchievementsOf({ id: str(e.id), title, summary }, list).map(({ title, kind, date }) => ({ title, kind, date })).slice(0, 20) };
    const c = caseOf(e.case); if (c) work.case = c;
    if (FREE_WORKS.test(title)) work.free = true;
    works.push(work);
  }
  // Works with a structured case and with recognition first: they are the strongest arguments in a letter.
  works.sort((a, b) => Number(Boolean(b.case)) - Number(Boolean(a.case)) || b.achievements.length - a.achievements.length);
  const principles = (entries as LibraryEntry[]).filter(e => e && e.category === "principles" && e.private !== true).map(e => str(e.title)).filter(Boolean).slice(0, 12);
  return { available: true, observedAt: now.toISOString(), source: "PersonaCore: data/memory/owner_libraries.json, achievements.json (публичная часть)", works, principles, rules: PORTFOLIO_RULES };
}

export async function readOutreachPortfolio(runner: PersonaRunner = defaultPersonaRunner, now = new Date()): Promise<OutreachPortfolio> {
  const home = runner.home();
  if (!home) throw new Error("PersonaCore не найдена.");
  const [library, achievements] = await Promise.all([
    runner.readText(join(home, "data", "memory", "owner_libraries.json")).then(parse),
    runner.readText(join(home, "data", "memory", "achievements.json")).then(parse),
  ]);
  return buildOutreachPortfolio(library, achievements, now);
}

// An offer of an existing work, not a credential: «selected for the official programme» and «вошла в программу
// фестиваля» stay allowed; «for Satosphère programming», «в ваш репертуар», «предлагаю показ» do not.
const OFFER = /screening rights|exhibition rights|distribution rights|права на (?:показ|прокат|демонстрац|трансляц)|(?:предлага\S*|предложить|offer\S*|propos\S*)\s+(?:\S+\s+){0,4}(?:показ|прокат|демонстрац|трансляц|screening|showing|presentation|exhibition)|в\s+ваш\S*\s+(?:\S+\s+)?(?:программ|репертуар|каталог|афиш)/i;
const OFFER_TO_VENUE = /(?:^|\s)(?:to|for|into|To|For|Into)\s+(?:(?:your|its|Your|Its)\s+)?(?:\p{Lu}\S*\s+){0,2}(?:programming|programme|program|repertoire|catalog(?:ue)?|screenings?|playlist)\b/u;

/** Owner, 15.12.2026: no licence or screening of a specific work without him; «Сны о космосе» not promoted. */
export function workOfferProblem(subject: string, text: string): { reason: string; message: string } | undefined {
  const all = `${subject}\n${text}`;
  if (EXCLUDED_WORKS.test(all)) return { reason: "excluded_work", message: "«Сны о космосе» по решению Сергея не продвигаются. Убери упоминание." };
  if (/licen[cs]|лиценз/i.test(all)) return { reason: "work_offer_needs_owner", message: "Лицензирование произведений предлагает только Сергей. Предложи участие художником и автором концепции в новых проектах компании." };
  for (const sentence of all.split(/(?<=[.!?])\s+|\n+/)) {
    if (KNOWN_WORK_TITLES.test(sentence) && (OFFER.test(sentence) || OFFER_TO_VENUE.test(sentence)))
      return { reason: "work_offer_needs_owner", message: `Похоже на предложение показа или проката готового произведения («${sentence.trim().slice(0, 140)}»). Это решает только Сергей. Готовые работы — как примеры и достижения; предлагай создание новой работы или авторскую концепцию.` };
  }
  return undefined;
}
