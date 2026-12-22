import { describe, expect, it } from "vitest";
import { validateReview, reviewFingerprint, analyseCatalogReview } from "./review";
import type { Catalog, Project, Research } from "./types";
const f={text:"полезно",kind:"claim" as const,citations:[]};
function project(id:string):Project {return {id,name:id,sourceKey:"example/"+id,sourceType:"github",canonicalUrl:"https://github.com/example/"+id,createdAt:"2026-12-20",decisions:[],watch:{enabled:false,intervalDays:7},research:[{id:"r"+id,completedAt:"2026-12-20",snapshot:{description:"тест",archived:false},analysis:{description:f,capabilities:[],practicalValue:f,superiority:f},recommendation:{status:"watch",reason:"проверить"}} as unknown as Research]};}
const catalog=():Catalog=>({schemaVersion:1,projects:[project("a"),project("b")],jobs:[],inventory:[]});
const row=(projectId:string,action:"archive"|"keep"|"synthesis"|"uncertain",relatedIds:string[]=[])=>({projectId,action,relatedIds,reason:"обоснование",proposal:""});
describe("catalog revision",()=>{
 it("requires exact full coverage",()=>{expect(()=>validateReview({entries:[row("a","keep")]},catalog())).toThrow();expect(()=>validateReview({entries:[row("a","keep"),row("a","keep")]},catalog())).toThrow();});
 it("protects projects with owner decisions, pending work and mutually archived alternatives",()=>{const s=catalog();s.projects[0].watch.enabled=true;expect(validateReview({entries:[row("a","archive",["b"]),row("b","keep")]},s)[0].action).toBe("uncertain");s.projects[0].watch.enabled=false;expect(validateReview({entries:[row("a","archive",["b"]),row("b","archive",["a"])]},s).every(e=>e.action==="uncertain")).toBe(true);s.projects[0].research=[];expect(validateReview({entries:[row("a","archive"),row("b","keep")]},s)[0].action).toBe("uncertain")});
 it("allows a supported model proposal, rejects invalid synthesis",()=>{const s=catalog();expect(validateReview({entries:[row("a","archive",["b"]),row("b","keep")]},s)[0].action).toBe("archive");expect(validateReview({entries:[row("a","synthesis"),row("b","keep")]},s)[0].action).toBe("uncertain")});
 it("fingerprint changes when a project decision changes",()=>{const s=catalog();const before=reviewFingerprint(s);s.projects[0].decisions.push({status:"watch",note:"нужен",at:"2026-12-20"});expect(reviewFingerprint(s)).not.toBe(before)});
 it("calls a read-only model once using all active projects",async()=>{const s=catalog();const r=await analyseCatalogReview(s,"codex-subscription",{},async request=>{expect(request.readOnlyJson).toBe(true);expect(JSON.parse(request.prompt).projects.length).toBe(2);return {text:JSON.stringify({entries:[row("a","archive",["b"]),row("b","keep")]}),model:"mock",provider:"codex-subscription"} as any;});expect(r.entries.length).toBe(2)});
});
