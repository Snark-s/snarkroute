import { describe, it, expect, vi } from "vitest";
import { cleanDesktopPreferences, desktopInventory, groupDesktopProcesses, selectDesktopItems, DesktopMemoryProfile, type DesktopMemoryRuntime, closeDesktopWindows } from "./desktop-memory-profile";
const row=(pid:number,name:string,path:string,session=1,ram=100)=>({pid,parent:0,name,path,session,started:"1",window:true,ram,privateRam:ram/2,vram:null});
const items=()=>groupDesktopProcesses({session:1,gpuFree:null,rows:[
  row(1,"Notion",String.raw`C:\Users\serge\AppData\Local\Programs\Notion\Notion.exe`),
  row(2,"Notion",String.raw`C:\Users\serge\AppData\Local\Programs\Notion\Notion.exe`),
  row(3,"copilotapp",String.raw`C:\Program Files\Microsoft\Copilot\Application\copilotapp.exe`),
  row(4,"chrome",String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`),
  row(5,"new-app",String.raw`C:\Apps\New\new-app.exe`),
  row(6,"Notion",String.raw`C:\Users\serge\AppData\Local\Programs\Notion\Notion.exe`,2),
  row(7,"System","",0),
]});
describe("desktop memory profiles",()=>{
  it("groups processes by executable and session without inventing VRAM",()=>{
    const rows=items();expect(rows).toHaveLength(6);
    const notion=rows.find(x=>x.kind==="notion")!;
    expect(notion.processes.map(x=>x.pid)).toEqual([1,2]);
    expect(notion.privateRam).toBe(100);expect(notion.vram).toBeNull();
    expect(rows.find(x=>x.processes[0].pid===6)?.risk).toBe("protected");
  });
  it("keeps unknown and protected applications out of every profile even with a low user label",()=>{
    const rows=items(), ids=rows.map(x=>x.id);
    const p=cleanDesktopPreferences({enabled:true,profile:"custom",selected:ids,labels:Object.fromEntries(ids.map(id=>[id,"low"]))});
    expect(selectDesktopItems(rows,p).map(x=>x.kind).sort()).toEqual(["copilot","notion"]);
  });
  it("distinguishes unavailable paths and unclassified package apps from protected processes",()=>{
    const rows=groupDesktopProcesses({session:1,gpuFree:null,rows:[
      row(20,"new-app",""),
      row(21,"nvim",String.raw`C:\Tools\Neovim\bin\nvim.exe`),
      row(22,"new-package",String.raw`C:\Program Files\WindowsApps\New.App\new-package.exe`),
      row(23,"claude",""),
      row(24,"Memory Compression",""),
    ]});
    expect(rows.map(r=>[r.name,r.risk,r.eligible])).toEqual([
      ["new-app","unknown",false],["nvim","unknown",false],["new-package","unknown",false],
      ["claude","protected",false],["Memory Compression","protected",false],
    ]);
    expect(rows[0].reason).toContain("путь");
    expect(rows[3].reason).toContain("агент");
  });
  it("light profile is low-risk only; maximum respects exclusion and user risk",()=>{
    const rows=items(), notion=rows.find(x=>x.kind==="notion")!,copilot=rows.find(x=>x.kind==="copilot")!;
    expect(selectDesktopItems(rows,cleanDesktopPreferences({profile:"light"})).map(x=>x.kind)).toEqual(["copilot"]);
    expect(selectDesktopItems(rows,cleanDesktopPreferences({profile:"maximum",excluded:[copilot.id]})).map(x=>x.kind)).toEqual(["notion"]);
    expect(selectDesktopItems(rows,cleanDesktopPreferences({profile:"maximum",labels:{[notion.id]:"high"}})).map(x=>x.kind)).toEqual(["copilot"]);
  });
  it("rejects invalid identifiers and labels",()=>{
    const p=cleanDesktopPreferences({enabled:"yes",profile:"invalid",selected:["../x","123"],labels:{"bad":"low"}});
    expect(p).toEqual({enabled:false,profile:"light",selected:[],excluded:[],backgroundSelected:[],highSelected:[],labels:{}});
  });
  it.skipIf(process.platform!=="win32"||process.env.DESKTOP_MEMORY_LIVE!=="1")("reads live Windows process inventory without closing any app",async()=>{
    const inv=await desktopInventory(), rows=groupDesktopProcesses(inv);
    expect(inv.rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeGreaterThan(0);
    console.log(JSON.stringify({processes:inv.rows.length,groups:rows.length,gpuFreeMiB:inv.gpuFree,top:rows.slice(0,8).map(x=>({name:x.name,privateRamMiB:x.privateRam,vramMiB:x.vram,risk:x.risk}))}));
  },30000);
});

describe("desktop memory transitions",()=>{
  function harness(){
    const notion=row(10,"Notion","C:\\Users\\serge\\AppData\\Local\\Programs\\Notion\\Notion.exe");
    const copilot={...row(11,"copilotapp","C:\\Program Files\\Microsoft\\Copilot\\Application\\copilotapp.exe"),window:false};
    const chrome=row(12,"chrome","C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
    const dwm=row(13,"dwm","C:\\Windows\\System32\\dwm.exe");
    const unknown=row(14,"unknown","C:\\Apps\\unknown.exe");
    const initial=[notion,copilot,chrome,dwm,unknown];
    let live=[...initial];
    let disk:unknown;
    const closed:number[]=[],terminated:number[]=[],restarted:string[]=[];
    const inventory=async()=>({session:1,gpuFree:1000,rows:structuredClone(live)});
    const io:DesktopMemoryRuntime={available:()=>true,inventory,
      close:async(rows)=>{closed.push(...rows.map(p=>p.pid));live=live.filter(p=>!closed.includes(p.pid));return rows.map(p=>p.pid);},
      background:async(groups)=>{const pids=groups.flatMap(g=>g.processes.map(p=>p.pid));terminated.push(...pids);live=live.filter(p=>!pids.includes(p.pid));return pids;},
      start:async(items)=>{for(const i of items){restarted.push(i.name);const old=initial.find(p=>p.name===i.name)!;live.push({...old,pid:old.pid+100});}return items.map(i=>i.id);},
      wait:async()=>{}
    };
    const store={readState:async<T>(_name:string,fallback:T)=>structuredClone(disk??fallback) as T,writeState:async(_name:string,value:unknown)=>{disk=structuredClone(value);}};
    const profile=new DesktopMemoryProfile(store,io);
    const ids=groupDesktopProcesses({session:1,gpuFree:1000,rows:initial});
    return {profile,io,store,ids,closed,terminated,restarted,live:()=>live,setLive:(next:typeof live)=>{live=next;},disk:()=>disk};
  }
  it("closes only permitted groups, restores only confirmed closures, and never duplicates on repeated actions",async()=>{
    const h=harness(), copilot=h.ids.find(i=>i.kind==="copilot")!;
    await h.profile.configure({enabled:true,profile:"maximum",backgroundSelected:[copilot.id]});
    const result=await h.profile.enter();
    expect(h.closed).toEqual([10]);expect(h.terminated).toEqual([11]);
    expect(h.live().map(p=>p.pid)).toEqual([12,13,14]);
    expect(result).toContain("Notion: закрыто");
    expect((await h.profile.status()).snapshot?.items.every(i=>i.state==="closed")).toBe(true);
    await h.profile.enter();expect(h.closed).toEqual([10]);
    const restored=await h.profile.leave();
    expect(h.restarted.sort()).toEqual(["Notion","copilotapp"]);
    expect(restored).toContain("Notion: снова запущено");
    expect((await h.profile.status()).snapshot).toBeUndefined();
    await h.profile.leave();expect(h.restarted).toHaveLength(2);
  });
  it("never force-closes an unapproved tray app, and does not restart a skipped app",async()=>{
    const h=harness();
    h.io.close=vi.fn(async()=>[]);
    await h.profile.configure({enabled:true,profile:"maximum"});
    const result=await h.profile.enter();
    expect(h.terminated).toEqual([]);expect(result.some(x=>x.includes("не разрешено"))).toBe(true);
    expect((await h.profile.status()).snapshot).toBeUndefined();
    await h.profile.leave();expect(h.restarted).toEqual([]);
  });
  it("does not relaunch if app already opened manually, keeps failed restart in durable snapshot",async()=>{
    const h=harness();
    await h.profile.configure({enabled:true,profile:"maximum"});
    await h.profile.enter();
    h.io.start=vi.fn(async()=>[]);
    await h.profile.leave();
    expect((await h.profile.status()).snapshot?.items.map(i=>i.name)).toEqual(["Notion"]);
    h.setLive([...h.live(),row(99,"Notion","C:\\Users\\serge\\AppData\\Local\\Programs\\Notion\\Notion.exe")]);
    const restored=await new DesktopMemoryProfile(h.store,h.io).leave();
    expect(restored).toContain("Notion: уже работает");
    expect((await h.profile.status()).snapshot).toBeUndefined();
    expect(h.io.start).toHaveBeenCalledTimes(1);
  });
  it("does not unload while the profile is disabled",async()=>{
    const h=harness();await h.profile.configure({enabled:false,profile:"maximum"});
    await h.profile.enter();expect(h.closed).toEqual([]);expect(h.terminated).toEqual([]);
  });
  it("saves and releases the submitted profile without enabling the automatic link",async()=>{
    const h=harness(), notion=h.ids.find(i=>i.kind==="notion")!;
    const result=await h.profile.release({enabled:false,profile:"custom",selected:[notion.id]});
    expect(result).toMatchObject({preferences:{enabled:false},attempted:1,closed:1,results:["Notion: закрыто"]});
    expect(h.closed).toEqual([10]);
    const again=await h.profile.release({enabled:true,profile:"maximum"});
    expect(again).toMatchObject({preferences:{enabled:false},attempted:0,closed:0});
    expect(again.results[0]).toContain("Вернуть приложения");
  });
  it("reports a windowless selection without performing a second inventory or touching processes",async()=>{
    const h=harness(), copilot=h.ids.find(i=>i.kind==="copilot")!;
    const inventory=vi.spyOn(h.io,"inventory");
    const close=vi.spyOn(h.io,"close"), background=vi.spyOn(h.io,"background");
    const result=await h.profile.release({profile:"custom",selected:[copilot.id]});
    expect(result).toMatchObject({attempted:0,closed:0});
    expect(result.results[0]).toContain("Разрешить завершение без окна");
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(background).not.toHaveBeenCalled();
    expect((await h.profile.status()).snapshot).toBeUndefined();
  });
  it("recognizes the exact packaged apps without unprotecting unrelated WindowsApps",()=>{
    const rows=groupDesktopProcesses({session:1,gpuFree:null,rows:[
      row(20,"PhoneExperienceHost","C:\\Program Files\\WindowsApps\\Microsoft.YourPhone_1.0.0.0_x64__8wekyb3d8bbwe\\PhoneExperienceHost.exe"),
      row(21,"unrelated","C:\\Program Files\\WindowsApps\\Fake.App_1.0_x64__test\\unrelated.exe"),
      row(22,"fake","C:\\Program Files\\WindowsApps\\Microsoft.YourPhone_1.0.0.0_x64__8wekyb3d8bbwe\\PhoneExperienceHost.exe"),
    ]});
    expect(rows.find(x=>x.kind==="phone")?.backgroundCapable).toBe(true);
    expect(rows.find(x=>x.name==="unrelated")?.eligible).toBe(false);
  });
});

describe("real Windows close adapter",()=>{
  it.skipIf(process.platform!=="win32"||process.env.DESKTOP_MEMORY_WINDOW_TEST!=="1")("closes only a disposable window created by this test",async()=>{
    const {spawn,execFileSync}=await import("node:child_process");
    const ps="C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const child=spawn(process.env.DESKTOP_MEMORY_TEST_PYTHONW??"pythonw.exe",["-c","import tkinter as t; root=t.Tk(); root.title('SnarkRoute temporary resource test'); root.geometry('300x100'); root.mainloop()"],{windowsHide:false,stdio:"ignore"});
    try{
      const pid=child.pid!;
      let p:ReturnType<typeof row>|undefined;
      for(let i=0;i<12;i++){
        await new Promise(r=>setTimeout(r,400));
        if(child.exitCode!==null)break;
        const raw=execFileSync(ps,["-NoProfile","-Command","$p=Get-Process -Id "+pid+"; [pscustomobject]@{pid=$p.Id;parent=0;name=$p.ProcessName;path=$p.Path;session=$p.SessionId;started=$p.StartTime.ToFileTimeUtc().ToString();window=([int64]$p.MainWindowHandle -ne 0);ram=0;privateRam=0;vram=0}|ConvertTo-Json -Compress"],{encoding:"utf8",windowsHide:true});
        const v=JSON.parse(raw);
        if(v.window){p=v;break;}
      }
      expect(p).toBeDefined();
      expect(await closeDesktopWindows([{...p!,started:"0"}])).toEqual([]);
      expect(child.exitCode).toBeNull();
      expect(await closeDesktopWindows([p!])).toEqual([pid]);
      for(let i=0;i<20&&child.exitCode===null;i++)await new Promise(r=>setTimeout(r,200));
      expect(child.exitCode).toBe(0);
    }finally{if(child.exitCode===null)child.kill();}
  },45000);
});

describe("high-risk opt-in",()=>{
  it("allows a verified After Effects window with high-risk confirmation and keeps render workers protected",()=>{
    const rows=groupDesktopProcesses({session:1,gpuFree:null,rows:[
      row(50,"AfterFX",String.raw`C:\Program Files\Adobe\Adobe After Effects 2026\Support Files\AfterFX.exe`),
      row(51,"aerender",String.raw`C:\Program Files\Adobe\Adobe After Effects 2026\Support Files\aerender.exe`),
      row(52,"AfterFX",String.raw`C:\Downloads\AfterFX.exe`),
    ]});
    const ids=rows.map(x=>x.id);
    expect(rows.map(x=>x.risk)).toEqual(["high","protected","protected"]);
    expect(selectDesktopItems(rows,cleanDesktopPreferences({profile:"custom",selected:ids,highSelected:ids})).map(x=>x.kind)).toEqual(["after-effects"]);
  });
  it("allows a verified editor only with explicit confirmation, never system processes",()=>{
    const rows=groupDesktopProcesses({session:1,gpuFree:null,rows:[
      row(40,"Photoshop","C:\\Program Files\\Adobe\\Adobe Photoshop (Beta)\\Photoshop.exe"),
      row(41,"dwm","C:\\Windows\\System32\\dwm.exe"),
      row(42,"chrome","C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"),
    ]});
    const ps=rows.find(x=>x.name==="Photoshop")!;
    expect(ps.risk).toBe("high");expect(ps.eligible).toBe(true);
    const ids=rows.map(x=>x.id);
    expect(selectDesktopItems(rows,cleanDesktopPreferences({profile:"maximum",selected:ids,highSelected:ids}))).toEqual([]);
    expect(selectDesktopItems(rows,cleanDesktopPreferences({profile:"custom",selected:ids}))).toEqual([]);
    expect(selectDesktopItems(rows,cleanDesktopPreferences({profile:"custom",selected:ids,highSelected:ids})).map(x=>x.name)).toEqual(["Photoshop"]);
    expect(selectDesktopItems(rows,cleanDesktopPreferences({profile:"custom",selected:ids,labels:{[ps.id]:"low"}}))).toEqual([]);
  });
});
