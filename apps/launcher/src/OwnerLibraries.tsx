import { useRemembered } from "./remembered";
import { humanError } from "./workshopResource";
import { useEffect, useMemo, useState } from "react";
import { BookOpen, Lightbulb, Trophy, Search, RefreshCw, LockKeyhole, Library, UserRound, Palette, Clapperboard, Wrench, FlaskConical, UsersRound, Boxes, Compass, FolderOpen } from "lucide-react";
import { ownerHeaders } from "./AgentOpsPanel";
import "./owner-libraries.css";

const categories = [
  ["all","Все записи",BookOpen],["persona","Персона",UserRound],["documents","Документы",LockKeyhole],
  ["styles","Стили",Palette],["works","Произведения",Clapperboard],["achievements","Достижения",Trophy],
  ["ideas","Идеи",Lightbulb],["solutions","Решения",Wrench],["experiments","Эксперименты",FlaskConical],
  ["contacts","Контакты",UsersRound],["materials","Материалы",Boxes],["principles","Принципы",Compass],
  ["projects","Рабочие проекты",FolderOpen],
] as const;
type Category = typeof categories[number][0];
type Idea = { idea_id:string; title:string; idea:string; tags?:string[]; created_at:string; source_event_ids?:string[] };
type Achievement = { id:string; title:string; kind:string; project:string; date:string; text:string; tags?:string[]; source:string; visibility?:string; publication_note?:string };
type Case = {concept?:string;task?:string;challenges?:string;solutions?:string;role?:string;result?:string;competencies?:string[];audiences?:string[];awards?:{kind:string;title:string;date?:string;source?:string}[];sources?:string[];restrictions?:string[];private_notes?:string[];updated?:string};
type Material = {kind:string;url_or_path:string;note:string};
type Entry = {id:string; category:Exclude<Category,"all"|"documents">;title:string;text:string;date:string;tags:string[];source?:string;url?:string;note?:string;project?:string;private?:boolean;kind?:string;case?:Case;materials?:Material[]};
const caseParts:[keyof Case,string][]=[["concept","Концепция"],["task","Задача"],["challenges","Сложности"],["solutions","Решения"],["role","Роль Сергея"],["result","Результат"]];
const materialKinds:Record<string,string>={page:"Страница",video:"Видео",photo:"Фото",article:"Публикация",archive_folder:"Артархив"};
const caseText=(c?:Case)=>c?[...caseParts.map(([k])=>c[k]),...(c.competencies??[]),...(c.audiences??[]),...(c.awards??[]).map(a=>a.title)].join(" "):"";
function CaseView({entry}:{entry:Entry}){
  const c=entry.case;if(!c&&!entry.materials?.length)return null;
  return <div className="olCase">
    {c&&caseParts.map(([k,label])=>c[k]?<p key={k}><strong>{label}.</strong> {c[k] as string}</p>:null)}
    {!!c?.competencies?.length&&<p><strong>Компетенции.</strong> {c.competencies.join("; ")}</p>}
    {!!c?.audiences?.length&&<p><strong>Кому интересно.</strong> {c.audiences.join("; ")}</p>}
    {!!c?.awards?.length&&<><p><strong>Награды, отборы, показы</strong></p><ul>{c.awards.map((a,i)=><li key={i}>{a.kind&&<em>{a.kind}: </em>}{a.title}{a.date&&<> · {a.date.slice(0,10)}</>}</li>)}</ul></>}
    {!!entry.materials?.length&&<><p><strong>Материалы</strong></p><ul>{entry.materials.map((m,i)=><li key={i}><em>{materialKinds[m.kind]??m.kind}: </em>{safeUrl(m.url_or_path)?<a href={safeUrl(m.url_or_path)} target="_blank" rel="noreferrer">{m.url_or_path}</a>:<code>{m.url_or_path}</code>}{m.note&&<> — {m.note}</>}</li>)}</ul></>}
    {!!c?.restrictions?.length&&<div className="olCaseRestrictions"><strong>Ограничения</strong><ul>{c.restrictions.map((r,i)=><li key={i}>{r}</li>)}</ul></div>}
    {!!c?.private_notes?.length&&<div className="olCasePrivate"><strong><LockKeyhole size={12}/> Только для себя</strong><ul>{c.private_notes.map((r,i)=><li key={i}>{r}</li>)}</ul></div>}
    {!!c?.sources?.length&&<p className="olSource">Источники кейса: {c.sources.join(", ")}</p>}
  </div>;
}
type Doc = {id:string;title:string;status:string;source:string;note:string};
type Data = {ideas:Idea[];achievements:Achievement[];entries?:Entry[];documents?:Doc[]};
const safeUrl=(s?:string)=>{try{const u=new URL(s??"");return u.protocol==="https:"||u.protocol==="http:"?u.href:undefined}catch{return undefined}};

export function OwnerLibraries({apiBase,active}:{apiBase:string;active:boolean}) {
  const [data,setData]=useState<Data>();const [error,setError]=useState("");const [busy,setBusy]=useState(false);
  const [revision,setRevision]=useState(0);const [category,setCategory]=useRemembered("libraries.category","all") as [Category,(value:Category)=>void];const [query,setQuery]=useRemembered("libraries.query","");const [tag,setTag]=useRemembered("libraries.tag","");
  useEffect(()=>{
    if(!active)return;
    let alive=true;const controller=new AbortController();setBusy(true);setError("");
    void(async()=>{try{
      const response=await fetch(apiBase+"/api/workshop/owner-libraries",{headers:await ownerHeaders(),cache:"no-store",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])});
      const body=await response.json();if(!response.ok||!body.ok)throw new Error(body.error||"HTTP "+response.status);if(alive)setData(body);
    }catch(reason){if(alive){setData(undefined);setError(humanError(reason))}}finally{if(alive)setBusy(false)}})();
    return()=>{alive=false;controller.abort()};
  },[apiBase,active,revision]);
  const entries=useMemo<Entry[]>(()=>data?[
    ...data.ideas.map(i=>({id:i.idea_id,category:"ideas" as const,title:i.title,text:i.idea,date:i.created_at,tags:i.tags??[],source:i.source_event_ids?.length?i.source_event_ids.join(", "):undefined})),
    ...data.achievements.map(a=>({id:a.id,category:"achievements" as const,title:a.title,text:a.text,date:a.date,tags:a.tags??[],source:a.source,note:a.publication_note,project:a.project,kind:a.kind,private:a.visibility==="private"})),
    ...(data.entries??[]),
  ].sort((a,b)=>b.date.localeCompare(a.date)):[],[data]);
  const scoped=entries.filter(e=>category==="all"||category===e.category);
  const tags=[...new Set(scoped.flatMap(e=>e.tags))].sort((a,b)=>a.localeCompare(b,"ru"));
  const terms=query.trim().toLocaleLowerCase("ru").split(/\s+/).filter(Boolean);
  const filtered=scoped.filter(e=>(!tag||e.tags.includes(tag))&&terms.every(t=>[e.title,e.text,e.project,e.kind,caseText(e.case),...e.tags].join(" ").toLocaleLowerCase("ru").includes(t)));
  return <div className="ownerLibraries">
    <div className="olHeading"><div><span className="olEyebrow"><Library size={16}/> ПЕРСОНАЛЬНЫЙ АРХИВ</span><h2>Библиотеки</h2><p>Работы, достижения и знания · PersonaCore</p></div><button className="olRefresh" onClick={()=>setRevision(n=>n+1)} disabled={busy}><RefreshCw size={16} className={busy?"spin":undefined}/> Обновить</button></div>
    <div className="olLayout">
      <div className="olContent">
    {category!=="documents"&&<div className="olControls"><label className="olSearch"><Search size={17}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Поиск по названиям, описаниям и тегам" aria-label="Поиск по библиотекам"/></label><select aria-label="Фильтр по тегам" value={tag} onChange={e=>setTag(e.target.value)}><option value="">Все теги</option>{tags.map(t=><option key={t}>{t}</option>)}</select></div>}
    {error?<p className="olError" role="alert">{error}</p>:!data?<p>Загрузка библиотек…</p>:category==="documents"?<><p><LockKeyhole size={16}/> Отдельный раздел. Реквизиты не включаются в общий поиск; документы без подтверждённого защищённого хранилища отображаются только как карточки состояния.</p><div className="olEntries">{(data.documents??[]).map(d=><article key={d.id} className="olEntry"><div className="olMeta"><LockKeyhole size={14}/> {d.status==="awaiting_encryption_approval"?"Ожидает защиты":d.status==="details_missing"?"Нет реквизитов":d.status}</div><h3>{d.title}</h3><p>{d.note}</p><p className="olSource">Источник: {d.source}</p></article>)}</div></>:<><div className="olCount">Найдено: {filtered.length}</div><div className="olEntries">{filtered.map(e=><details key={e.id} className="olEntry"><summary><div className="olMeta"><span>{e.kind??categories.find(c=>c[0]===e.category)?.[1]}</span>{e.date&&<time>{e.date.slice(0,10)}</time>}{e.private&&<span><LockKeyhole size={12}/> Частное</span>}{e.case&&<span>Кейс</span>}</div><h3>{e.title}</h3>{e.project&&<p>{e.project}</p>}<div className="olExcerpt">{e.text}</div><div className="olTags">{e.tags.map(t=><span key={t}>{t}</span>)}</div></summary><div className="olDetails"><p>{e.text}</p><CaseView entry={e}/>{safeUrl(e.url)&&<p><a href={safeUrl(e.url)} target="_blank" rel="noreferrer">Открыть проект ↗</a></p>}{e.source&&<p className="olSource">Источник: {e.source}</p>}{e.note&&<p className="olSource">{e.note}</p>}</div></details>)}</div>{!filtered.length&&<p>Нет записей по этому запросу.</p>}</>}
      </div>
    <aside className="olSidebar" aria-label="Разделы библиотек"><nav className="olCategories" aria-label="Библиотеки">{categories.map(([id,label,Icon])=>{
      const count=id==="all"?entries.length:id==="documents"?data?.documents?.length??0:entries.filter(e=>e.category===id).length;
      return <button key={id} className={"olCategory "+(category===id?"selected":"")} onClick={()=>{setCategory(id);setTag("")}} aria-pressed={category===id}><Icon size={21}/><span>{label}</span><strong>{data?count:"…"}</strong></button>
    })}</nav></aside>
    </div>
  </div>;
}
