import type { FastifyInstance, FastifyRequest } from "fastify";
import { join } from "node:path";
import { defaultPersonaRunner, type PersonaRunner } from "../mcp/persona-tools";
import { agentOpsInstance } from "../agent-ops";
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
type Entry = { id:string; category:Category; title:string; text:string; date:string; tags:string[]; source?:string; url?:string; private?:boolean };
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
    return {id:e.id,category:e.category,title:e.title,text:e.text,date:typeof e.date==="string"?e.date:"",tags:tagsOf(e.tags),source:e.source,url:e.url,private:e.private===true};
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
  const entries:Entry[] = [
    ...checkedEntries(library.entries),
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
