import type { FastifyInstance, FastifyRequest } from "fastify";
import { join } from "node:path";
import { defaultPersonaRunner, type PersonaRunner } from "../mcp/persona-tools";
import { agentOpsInstance } from "../agent-ops";
import { publicAchievementsOf } from "../buzha/outreach-portfolio";
import { resolveHttpIdentity } from "./agent-ops";
import { isLoopbackAddress, isLoopbackHost } from "./after-effects";

async function isOwner(request: FastifyRequest): Promise<boolean> {
  if (!isLoopbackAddress(request.ip) || !isLoopbackHost(request.hostname)) return false;
  try {
    const ops = await agentOpsInstance();
    return !!ops && resolveHttpIdentity(ops, request).kind === "owner";
  } catch { return false; }
}

const categories = ["persona","styles","works","solutions","experiments","materials","principles","contacts","projects"] as const;
type Category = typeof categories[number];
/** A work's case (26.12.2026, «Библиотека проектов»): what a curator needs to see that Sergei can do the job. */
type CaseAward = { kind:string; title:string; date?:string; source?:string };
type Case = Partial<Record<"concept"|"task"|"challenges"|"solutions"|"role"|"result",string>> & { competencies?:string[]; audiences?:string[]; awards?:CaseAward[]; sources?:string[]; restrictions?:string[]; private_notes?:string[]; updated?:string };
type Material = { kind:string; url_or_path:string; note:string };
type Entry = { id:string; category:Category; title:string; text:string; date:string; tags:string[]; source?:string; url?:string; private?:boolean; case?:Case; materials?:Material[] };
const text=(v:unknown)=>typeof v==="string"?v.trim():"";
const texts=(v:unknown)=>Array.isArray(v)?v.map(text).filter(Boolean):[];
function caseOf(v:unknown):Case|undefined {
  if(!v||typeof v!=="object"||Array.isArray(v)) return undefined;
  const c=v as Record<string,unknown>, out:Case={};
  for(const k of ["concept","task","challenges","solutions","role","result","updated"] as const) if(text(c[k])) out[k]=text(c[k]);
  for(const k of ["competencies","audiences","sources","restrictions","private_notes"] as const) if(texts(c[k]).length) out[k]=texts(c[k]);
  return Object.keys(out).length?out:undefined;
}
const materialsOf=(v:unknown):Material[]|undefined=>{
  const list=Array.isArray(v)?v.filter((m):m is Record<string,unknown>=>!!m&&typeof m==="object").map(m=>({kind:text(m.kind)||"page",url_or_path:text(m.url_or_path),note:text(m.note)})).filter(m=>m.url_or_path):[];
  return list.length?list:undefined;
};
function stringValue(value:unknown):string {
  if(typeof value==="string") return value;
  if(Array.isArray(value)) return value.map(stringValue).filter(Boolean).join("; ");
  if(value && typeof value==="object") return Object.entries(value).map(([k,v])=>k+": "+stringValue(v)).join("\n");
  return value===undefined||value===null?"":String(value);
}
const tagsOf=(v:unknown):string[]=>Array.isArray(v)?v.filter((x):x is string=>typeof x==="string"):[];
function checkedEntries(v:unknown):Entry[] {
  if(!Array.isArray(v)) throw new Error("Неподдерживаемый формат библиотек PersonaCore.");
  return v.map((e:Entry)=>{
    if(!e||typeof e.id!=="string"||!categories.includes(e.category)||typeof e.title!=="string"||typeof e.text!=="string") throw new Error("Некорректная карточка библиотеки.");
    const entry:Entry={id:e.id,category:e.category,title:e.title,text:e.text,date:typeof e.date==="string"?e.date:"",tags:tagsOf(e.tags),source:e.source,url:e.url,private:e.private===true};
    const c=caseOf(e.case), m=materialsOf(e.materials);
    if(c) entry.case=c;
    if(m) entry.materials=m;
    return entry;
  });
}
export async function readOwnerLibraries(runner: PersonaRunner = defaultPersonaRunner) {
  const home = runner.home();
  if (!home) throw new Error("PersonaCore не найдена.");
  const parse = (text: string) => JSON.parse(text.replace(/^\uFEFF/, ""));
  const read = (path:string[])=>runner.readText(join(home,...path)).then(parse);
  const [ideas, achievements, library, personal, contacts, projects] = await Promise.all([
    runner.script(home, "ideas.py", ["list"]).then(parse),
    read(["data","memory","achievements.json"]),
    read(["data","memory","owner_libraries.json"]),
    read(["data","private","owner-profile.json"]),
    read(["data","memory","contact_book.json"]),
    read(["projects","registry.json"]),
  ]);
  if (!Array.isArray(ideas.ideas) || achievements.achievements_version !== 1 || !Array.isArray(achievements.achievements) ||
      library.libraries_version!==1 || personal.version!==1 || !Array.isArray(personal.documents) ||
      !Array.isArray(contacts.contacts) || !Array.isArray(projects.projects)) {
    throw new Error("Неподдерживаемый формат библиотек PersonaCore.");
  }
  // Awards live only in achievements.json; whatever a case itself says about them is ignored.
  const works=checkedEntries(library.entries);
  for(const e of works) if(e.case&&e.category==="works") {
    const awards=publicAchievementsOf({id:e.id,title:e.title,summary:e.text},achievements.achievements).map(a=>({kind:a.kind,title:a.title,date:a.date||undefined,source:a.id||undefined}));
    if(awards.length) e.case.awards=awards;
  }
  const entries:Entry[] = [
    ...works,
    ...checkedEntries(personal.entries),
    ...contacts.contacts.map((c:any):Entry=>({
      id:"contact-"+c.contact_id,category:"contacts",title:stringValue(c.display_name),
      text:[stringValue(c.relationship_summary),c.personally_known?"Лично знакомы":"",stringValue(c.contexts),stringValue(c.skills),stringValue(c.last_known_context),stringValue(c.boundaries),stringValue(c.recommendation_notes),stringValue(c.freshness_note)].filter(Boolean).join("\n\n"),
      date:stringValue(c.updated_at),tags:tagsOf(c.relationship_tags),
      source:"PersonaCore: contact_book.json / "+stringValue(c.contact_id)+(c.source_event_ids?.length?" / события: "+stringValue(c.source_event_ids):""),
      private:true,
    })),
    ...projects.projects.map((p:any):Entry=>({
      id:"registry-"+p.project_id,category:"projects",title:stringValue(p.name),
      text:"Запись рабочего реестра, не утверждение о завершении.\n"+(p.resources??[]).map((r:any)=>stringValue(r.role)+": "+stringValue(r.ref)).join("\n"),
      date:"",tags:tagsOf(p.aliases),source:"PersonaCore: projects/registry.json / "+stringValue(p.project_id),private:true,
    })),
  ];
  // Documents are metadata only; no secrets or personal document numbers in the catalog or search.
  const documents=personal.documents.map((d:any)=>({id:stringValue(d.id),title:stringValue(d.title),status:stringValue(d.status),source:stringValue(d.source),note:stringValue(d.note)}));
  return { ok: true, ideas: ideas.ideas, achievements: achievements.achievements, entries, documents };
}

export function registerOwnerLibraryRoutes(app: FastifyInstance) {
  app.get("/api/workshop/owner-libraries", async (request, reply) => {
    if (!await isOwner(request)) return reply.code(403).send({ok: false, error: "Нужен вход владельца в Мастерскую."});
    reply.header("Cache-Control", "no-store");
    try { return await readOwnerLibraries(); }
    catch { return reply.code(503).send({ok: false, error: "Не удалось прочитать библиотеки PersonaCore. Проверь подключение диска I: и формат данных."}); }
  });
}
