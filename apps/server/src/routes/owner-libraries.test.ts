import { describe, expect, it } from "vitest";
import { readOwnerLibraries } from "./owner-libraries";
import type { PersonaRunner } from "../mcp/persona-tools";
describe("owner libraries", () => {
  const ideas=[{idea_id:"i",title:"Idea",idea:"Text"}], achievements=[{id:"a",title:"Review",visibility:"private"}];
  const fileData:Record<string,unknown>={
    "achievements.json":{achievements_version:1,achievements},
    "owner_libraries.json":{libraries_version:1,entries:[{id:"w",category:"works",title:"Work",text:"Text",date:"",tags:[]}]},
    "owner-profile.json":{version:1,entries:[],documents:[{id:"d",title:"Passport",status:"pending",source:"source",note:"note",number:"MUST_NOT_EXPOSE"}]},
    "contact_book.json":{contacts:[{contact_id:"c",display_name:"Contact",relationship_summary:"Summary",privacy:"local_only",relationship_tags:["tag"]}]},
    "registry.json":{projects:[{project_id:"p",name:"Project",resources:[]}]}
  };
  const runner:PersonaRunner={
    home:()=>"persona",
    script:async(_home,name,args)=>{expect(name).toBe("ideas.py");expect(args).toEqual(["list"]);return JSON.stringify({ideas})},
    readText:async path=>{const name=path.split(/[/\\]/).at(-1)!;return "\uFEFF"+JSON.stringify(fileData[name])}
  };
  it("reads canonical sources and preserves existing ideas and achievements",async()=>{
    const d=await readOwnerLibraries(runner);expect(d.ideas).toEqual(ideas);expect(d.achievements).toEqual(achievements);
    expect(d.entries.map(e=>e.category)).toEqual(["works","contacts","projects"]);expect(d.entries[1].private).toBe(true);
  });
  it("returns document metadata separately and omits document numbers",async()=>{
    const d=await readOwnerLibraries(runner);expect(d.documents).toHaveLength(1);expect(JSON.stringify(d)).not.toContain("MUST_NOT_EXPOSE");expect(d.entries.some(e=>e.id==="d")).toBe(false);
  });
  it("passes a work's case and materials through, dropping junk fields",async()=>{
    const work={id:"w2",category:"works",title:"Work 2",text:"Text",date:"",tags:[],
      case:{concept:" Idea ",role:"Author",competencies:["a",3,""],awards:[{kind:"Award",title:"Old copy in the case",date:"2025"}],private_notes:["private fact"],junk:{x:1}},
      materials:[{kind:"video",url_or_path:"https://youtu.be/x",note:"film"},{kind:"page"}]};
    const d=await readOwnerLibraries({...runner,readText:async path=>{const name=path.split(/[/\\]/).at(-1)!;
      return JSON.stringify(name==="owner_libraries.json"?{libraries_version:1,entries:[work]}:name==="achievements.json"?{achievements_version:1,achievements:[
        {id:"a1",work_id:"w2",title:"Festival",honor:"Jury prize",kind:"Award",project:"Another name",date:"2025-01-02"},
        {id:"a2",title:"Named screening",kind:"Screening",project:"Work 2",date:"2024"},
        {id:"a3",work_id:"other",title:"Not this work",kind:"Award",project:"Work 2",date:"2025"},
        {id:"a4",work_id:"w2",title:"Private review",kind:"Review",project:"Work 2",date:"2025",visibility:"private"}]}:fileData[name])}});
    const e=d.entries.find(x=>x.id==="w2")!;
    expect(e.case).toEqual({concept:"Idea",role:"Author",competencies:["a"],awards:[{kind:"Award",title:"Festival — Jury prize",date:"2025-01-02",source:"a1"},{kind:"Screening",title:"Named screening",date:"2024",source:"a2"}],private_notes:["private fact"]});
    expect(e.materials).toEqual([{kind:"video",url_or_path:"https://youtu.be/x",note:"film"}]);
  });
  it("leaves entries without a case as they were",async()=>{
    const d=await readOwnerLibraries(runner);const w=d.entries.find(x=>x.id==="w")!;
    expect("case" in w).toBe(false);expect("materials" in w).toBe(false);
  });
  it("fails without PersonaCore",async()=>{await expect(readOwnerLibraries({...runner,home:()=>undefined})).rejects.toThrow("PersonaCore")});
  it("rejects wrong format instead of fabricating records",async()=>{await expect(readOwnerLibraries({...runner,readText:async()=>"{}"})).rejects.toThrow("формат")});
});
