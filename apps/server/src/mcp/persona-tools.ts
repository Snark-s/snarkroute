import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { personaHome } from "../routes/persona-agent";

/**
 * Read-only access to PersonaCore (D-05: facts about the owner live there) for every MCP client of the Workshop.
 * PersonaCore's own scripts do the reading, so its search logic and formats stay the single source of truth.
 * Contacts, raw data, embeddings and every write path (record / remember / ideas add) are deliberately absent.
 */
export const PERSONA_INSTRUCTIONS = " PersonaCore («персона») is the owner's memory about himself (D-05): his ideas, projects, profile and the canonical history of his conversations and texts. When the owner says «посмотри в персоне», use persona_ideas_search / persona_ideas_list for his ideas registry, persona_search_history for his texts and past dialogues, persona_profile for his identity profile. Read-only; jabberwock_* are task routes and do not read this memory.";

export interface PersonaRunner {
  home(): string | undefined;
  /** Runs a PersonaCore script with the given args and optional JSON stdin; resolves stdout. */
  script(home: string, name: string, args: string[], stdin?: unknown): Promise<string>;
  readText(path: string): Promise<string>;
}

const TEXT_LIMIT = 6_000;
const PROFILE_LIMIT = 60_000;

export const defaultPersonaRunner: PersonaRunner = {
  home: personaHome,
  script: (home, name, args, stdin) => new Promise((resolve, reject) => {
    const venv = join(home, ".venv", "Scripts", "python.exe");
    const python = existsSync(venv) ? venv : (process.env.PERSONA_PYTHON ?? "python");
    const child = execFile(python, [join(home, "scripts", name), ...args], {
      cwd: home, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: "utf8",
      env: { ...process.env, PERSONA_HOME: home, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" }
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(`PersonaCore ${name}: ${(stderr || error.message).toString().trim().slice(0, 2000)}`));
      else resolve(stdout.toString());
    });
    if (stdin !== undefined) child.stdin?.end(JSON.stringify(stdin), "utf8");
    else child.stdin?.end();
  }),
  readText: path => readFile(path, "utf8")
};

function clip(text: unknown, limit = TEXT_LIMIT): unknown {
  return typeof text === "string" && text.length > limit ? `${text.slice(0, limit)}… [+${text.length - limit} символов]` : text;
}

function parseJson(raw: string): unknown {
  return JSON.parse(raw.replace(/^﻿/, ""));
}

type Idea = { idea_id?: string; title?: string; idea?: string; tags?: unknown; created_at?: string; updated_at?: string };
function ideasOf(value: unknown): Idea[] {
  if (Array.isArray(value)) return value as Idea[];
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["ideas", "results", "matches"]) if (Array.isArray(record[key])) return record[key] as Idea[];
  }
  return [];
}

function compactIdea(entry: unknown, full: boolean): Record<string, unknown> {
  const record = (entry ?? {}) as Record<string, unknown>;
  const nested = record.idea && typeof record.idea === "object" ? record.idea as Idea : undefined;
  const idea = (nested ?? record) as Idea;
  return {
    id: idea.idea_id, title: idea.title, tags: idea.tags, created_at: idea.created_at,
    ...(nested ? { score: record.score, matched_on: record.matched_on } : {}),
    text: full ? clip(idea.idea) : clip(idea.idea, 300)
  };
}

export function registerPersonaTools(server: McpServer, runner: PersonaRunner = defaultPersonaRunner): void {
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const reply = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
  const guard = (operation: (home: string) => Promise<unknown>) => async () => {
    const home = runner.home();
    if (!home) return { ...reply({ ok: false, error: "PersonaCore не найдена: подключите диск I: или задайте PERSONA_HOME." }), isError: true };
    try { return reply({ ok: true, data: await operation(home) }); }
    catch (error) { return { ...reply({ ok: false, error: error instanceof Error ? error.message : String(error) }), isError: true }; }
  };

  server.registerTool("persona_status", {
    description: "PersonaCore («персона», the owner's memory about himself): whether it is reachable, where, and what this read-only bridge offers.",
    inputSchema: {}, annotations: readOnly
  }, async () => {
    const home = runner.home();
    return reply({ ok: true, data: { available: Boolean(home), home, tools: ["persona_ideas_search", "persona_ideas_list", "persona_search_history", "persona_profile"], readOnly: true } });
  });

  server.registerTool("persona_ideas_search", {
    description: "Search the owner's ideas registry in PersonaCore (philosophical concepts, story and art ideas, project ideas) by words; ranked by PersonaCore's own matcher.",
    inputSchema: { query: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(50).optional() }, annotations: readOnly
  }, async input => guard(async home => {
    const raw = parseJson(await runner.script(home, "ideas.py", ["search"], { query: input.query, limit: input.limit ?? 10 }));
    return { query: input.query, ideas: ideasOf(raw).map(entry => compactIdea(entry, true)) };
  })());

  server.registerTool("persona_ideas_list", {
    description: "List every idea in the owner's PersonaCore ideas registry: id, title, tags, date and the start of the text. Use persona_ideas_search for full texts.",
    inputSchema: {}, annotations: readOnly
  }, async () => guard(async home => {
    const ideas = ideasOf(parseJson(await runner.script(home, "ideas.py", ["list"])));
    return { total: ideas.length, ideas: ideas.map(entry => compactIdea(entry, false)) };
  })());

  server.registerTool("persona_search_history", {
    description: "Lexical search in PersonaCore's canonical history: the owner's imported texts, essays and past AI dialogues. Use the returned content as evidence; do not infer what is absent.",
    inputSchema: {
      query: z.string().trim().min(1).max(500).describe("Words, or an exact phrase in double quotes."),
      limit: z.number().int().min(1).max(20).optional(),
      from: z.string().max(40).optional().describe("Inclusive ISO-8601 start"), to: z.string().max(40).optional().describe("Inclusive ISO-8601 end")
    }, annotations: readOnly
  }, async input => guard(async home => {
    const args = [input.query, "--limit", String(input.limit ?? 5), "--json"];
    if (input.from) args.push("--from", input.from);
    if (input.to) args.push("--to", input.to);
    const results = parseJson(await runner.script(home, "search_history.py", args));
    return { query: input.query, results: (Array.isArray(results) ? results : []).map(result => {
      const r = result as Record<string, unknown>;
      return { event_id: r.event_id, timestamp: r.timestamp, source: r.source, event_type: r.event_type, actor: r.actor, snippet: r.snippet, content: clip(r.content), provenance: r.provenance };
    }) };
  })());

  server.registerTool("persona_profile", {
    description: "Read the owner's PersonaCore identity profile (identity/profile.json): active projects, preferences and facts with confidence and sources.",
    inputSchema: {}, annotations: readOnly
  }, async () => guard(async home => {
    const text = await runner.readText(join(home, "data", "memory", "identity", "profile.json"));
    return text.length > PROFILE_LIMIT ? { truncated: true, profile: text.slice(0, PROFILE_LIMIT) } : { truncated: false, profile: parseJson(text) };
  })());
}
