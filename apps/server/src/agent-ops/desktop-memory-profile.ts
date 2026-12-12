import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { freemem, totalmem } from "node:os";
import type { AgentOpsStore } from "./store";

const run = promisify(execFile);
const STATE = "desktop-memory-profile";
export type Risk = "low" | "medium" | "high" | "protected" | "unknown";
type Profile = "light" | "maximum" | "custom";
type Proc = { pid: number; parent: number; name: string; path: string; session: number; started: string; window: boolean; ram: number; privateRam: number | null; vram: number | null };
type Item = { id: string; name: string; path: string; processes: Proc[]; ram: number; privateRam: number | null; vram: number | null; risk: Risk; reason: string; eligible: boolean; kind?: string; explicit?: boolean; backgroundCapable?: boolean };
type Preferences = { enabled: boolean; profile: Profile; selected: string[]; excluded: string[]; backgroundSelected: string[]; highSelected: string[]; labels: Record<string, Risk> };
type RecordItem = { id: string; kind: string; path: string; name: string; session: number; state: "pending" | "closed"; appId?: string };
type Snapshot = { at: string; before: number; gpuBefore: number | null; after?: number; gpuAfter?: number | null; items: RecordItem[]; results: string[] };
type State = { preferences: Preferences; snapshot?: Snapshot; last?: string[] };
type Inventory = { session: number; rows: Proc[]; gpuFree: number | null };
const defaultState = (): State => ({ preferences: { enabled: false, profile: "light", selected: [], excluded: [], backgroundSelected: [], highSelected: [], labels: {} } });
type Rule = {kind:string; risk:Risk; pattern:RegExp; name:string; reason:string; explicit?:boolean; background?:boolean; appId?:string; ownerEditor?:boolean};
const rules: Rule[] = [
  {kind:"notion",name:"Notion",risk:"medium",pattern:/\\AppData\\Local\\Programs\\Notion\\Notion\.exe$/i,reason:"Заметки и документы: только штатное закрытие после сохранения."},
  {kind:"singularity",name:"SingularityApp",risk:"medium",pattern:/\\AppData\\Local\\singularityapp\\app-[^\\]+\\SingularityApp\.exe$/i,reason:"Менеджер задач: только штатное закрытие."},
  {kind:"copilot",name:"copilotapp",risk:"low",pattern:/\\Microsoft\\Copilot\\Application\\copilotapp\.exe$/i,reason:"Необязательный помощник. Фоновое завершение только по отдельному разрешению.",background:true},
  {kind:"yandex",name:"browser",risk:"medium",pattern:/\\Yandex\\YandexBrowser\\Application\\browser\.exe$/i,reason:"Возможны загрузки и формы: только по явному выбору и штатно.",explicit:true},
  {kind:"telegram",name:"Telegram",risk:"medium",pattern:/\\(?:AppData\\Roaming|Program Files(?: \(x86\))?)\\Telegram Desktop\\Telegram\.exe$/i,reason:"Мессенджер: возможны звонки и загрузки, только по явному выбору и штатно.",explicit:true},
  {kind:"qbittorrent",name:"qbittorrent",risk:"medium",pattern:/\\Program Files(?: \(x86\))?\\qBittorrent\\qbittorrent\.exe$/i,reason:"Торренты: закрывать только по явному выбору; передача данных остановится.",explicit:true},
  {kind:"punto",name:"punto",risk:"low",pattern:/\\Yandex\\Punto Switcher\\punto\.exe$/i,reason:"Автопереключение раскладки; можно временно завершить фоновый процесс по отдельному разрешению.",background:true,explicit:true},
  {kind:"phone",name:"PhoneExperienceHost",risk:"low",pattern:/\\Program Files\\WindowsApps\\Microsoft\.YourPhone_[^\\]+_8wekyb3d8bbwe\\PhoneExperienceHost\.exe$/i,reason:"Связь с телефоном: уведомления перестанут поступать до восстановления.",background:true,appId:"Microsoft.YourPhone_8wekyb3d8bbwe!App"},
  {kind:"ymusic",name:"Y.Music",risk:"medium",pattern:/\\Program Files\\WindowsApps\\A025C540\.Yandex\.Music_[^\\]+_vfvw9svesycw6\\Y\.Music\.exe$/i,reason:"Музыка: воспроизведение остановится. Только явный выбор и отдельное разрешение на фон.",background:true,explicit:true,appId:"A025C540.Yandex.Music_vfvw9svesycw6!App"},
  {kind:"whatsapp",name:"WhatsApp.Root",risk:"medium",pattern:/\\Program Files\\WindowsApps\\5319275A\.WhatsAppDesktop_[^\\]+_cv1g1gvanyjgm\\WhatsApp\.Root\.exe$/i,reason:"Мессенджер: возможны звонки и передача файлов. Только штатное закрытие по явному выбору.",explicit:true,appId:"5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App"},
  {kind:"photoshop",name:"Photoshop",risk:"high",pattern:/\\Program Files\\Adobe\\Adobe Photoshop[^\\]*\\Photoshop\.exe$/i,reason:"Редактор изображений. Сначала сохрани документы и закончи обработку. Только штатное закрытие окна; без принудительного завершения.",explicit:true,ownerEditor:true},
  {kind:"illustrator",name:"Illustrator",risk:"high",pattern:/\\Program Files\\Adobe\\Adobe Illustrator[^\\]*\\Support Files\\Contents\\Windows\\Illustrator\.exe$/i,reason:"Редактор векторной графики. Сначала сохрани макеты. Только штатное закрытие.",explicit:true,ownerEditor:true},
  {kind:"after-effects",name:"AfterFX",risk:"high",pattern:/\\Program Files\\Adobe\\Adobe After Effects[^\\]*\\Support Files\\AfterFX\.exe$/i,reason:"Редактор анимации. Сохрани проект и закончи рендер. Только штатное закрытие окна.",explicit:true,ownerEditor:true},
  {kind:"blender",name:"blender",risk:"high",pattern:/\\Program Files\\Blender Foundation\\Blender[^\\]*\\blender\.exe$/i,reason:"3D-редактор. Сохрани сцену и закончи рендер. Только штатное закрытие.",explicit:true,ownerEditor:true},
];
const ruleFor=(name:string,path:string)=>rules.find(r=>r.name.toLowerCase()===name.toLowerCase()&&r.pattern.test(path));
const windowsProcess = /^(system|idle|registry|memory compression|smss|csrss|wininit|winlogon|services|lsass|svchost|dwm|explorer|ctfmon|textinputhost|sihost|taskhostw|runtimebroker|msmpeng|securityhealth.*)$/i;
const nvidiaProcess = /^(nvidia.*|nvcontainer|nvdisplay\.container|nvsphelper64|nvbackend|nvnodejslauncher|nvngx_update|nvstream.*)$/i;
const agentProcess = /^(chrome|msedge|msedgewebview2|firefox|python.*|node|codex(?:[-_].*)?|claude(?:[-_].*)?|chatgpt|ollama.*|llama.*|vmmem.*|wsl.*|docker.*|snark.*|persona.*|powershell|pwsh|cmd|conhost|windowsterminal)$/i;
const networkProcess = /^(xray|happ|tunnel.*|dropbox|googledrivefs|onedrive)$/i;
const workProcess = /^(adobe.*|photoshop|illustrator|afterfx|aerender|blender|unrealeditor|touchdesigner|resolve|obs64|mixar)$/i;
function desktopProtection(p:Proc,session:number,rule?:Rule):string|undefined {
  if(p.session!==session||session<=0)return "Процесс вне интерактивной сессии владельца.";
  if(windowsProcess.test(p.name)||/\\Windows\\/i.test(p.path))return "Системный компонент Windows.";
  if(nvidiaProcess.test(p.name)||/\\NVIDIA Corporation\\/i.test(p.path))return "Компонент драйвера или приложений NVIDIA.";
  if(agentProcess.test(p.name)||/\\(?:SnarkRoute|SnarkBridge|PersonaCore|OpenAI)\\/i.test(p.path))return "Процесс может обслуживать агентов, браузерные сессии или текущие вычисления.";
  if(networkProcess.test(p.name)||/\\(?:Google\\Drive|Dropbox)\\/i.test(p.path))return "Процесс может поддерживать сетевое соединение или синхронизацию.";
  if(!rule?.ownerEditor&&workProcess.test(p.name))return "Для этого рабочего инструмента нет проверенного правила штатной выгрузки.";
  return undefined;
}
const idFor = (path: string, name: string, session: number) => createHash("sha256").update((path||name).toLowerCase()+"|"+session).digest("hex").slice(0,24);
const sumKnown = (a: (number|null)[]) => a.every(v=>v!==null) ? a.reduce<number>((s,v)=>s+(v??0),0) : null;

export function groupDesktopProcesses(inv: Inventory): Item[] {
  const groups = new Map<string,Proc[]>();
  for(const p of inv.rows) {
    const id=idFor(p.path,p.name,p.session);
    const items=groups.get(id)??[]; items.push(p); groups.set(id,items);
  }
  return [...groups].map(([id,processes])=>{
    const p=processes[0], rule=ruleFor(p.name,p.path);
    // PID 0 is a pseudo-process; Windows performance counters sometimes report all available memory under Idle.
    if (p.pid===0 || p.name.toLowerCase()==="idle") processes=processes.map(x=>({...x,ram:0,privateRam:null,vram:null}));
    const protection=desktopProtection(p,inv.session,rule);
    const eligible=Boolean(rule&&!protection);
    const risk: Risk=protection?"protected":rule?.risk??"unknown";
    const reason=protection??rule?.reason??(p.path?"Для этого пути нет проверенного способа закрытия и восстановления.":"Windows не предоставила путь к файлу процесса.");
    return {id,name:p.name,path:p.path,processes,ram:processes.reduce((s,x)=>s+x.ram,0),privateRam:sumKnown(processes.map(x=>x.privateRam)),vram:sumKnown(processes.map(x=>x.vram)),risk,reason,eligible,...(eligible&&rule?{kind:rule.kind,explicit:rule.explicit===true,backgroundCapable:rule.background===true}:{})};
  }).sort((a,b)=>(b.privateRam??b.ram)-(a.privateRam??a.ram));
}
const PS="C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
async function powershell(code:string):Promise<string>{
  const {stdout}=await run(PS,["-NoProfile","-NonInteractive","-Command",code],{encoding:"utf8",windowsHide:true,timeout:15000,maxBuffer:8*1024*1024});
  return stdout.trim().replace(/^\uFEFF/,"");
}
const head="[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false); $ErrorActionPreference='Stop';\n";
const inventoryScript=String.raw`
$session=(Get-Process -Id $PID).SessionId
$priv=@{}; try {Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | ForEach-Object {$priv[[string]$_.IDProcess]=[double]$_.WorkingSetPrivate/1MB}} catch {}
$parents=@{}; try {Get-CimInstance Win32_Process | ForEach-Object {$parents[[string]$_.ProcessId]=[int]$_.ParentProcessId}} catch {}
$gpu=@{}; $gpuKnown=$false
try {Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory | ForEach-Object {if($_.Name -match '^pid_(\d+)_'){$k=$Matches[1];$gpu[$k]+=[double]$_.DedicatedUsage/1MB}}; $gpuKnown=$true} catch {}
$rows=@(Get-Process | ForEach-Object {
 $p=$_;$path='';$started='';$window=$false
 try {$path=[string]$p.Path} catch {}; try {$started=$p.StartTime.ToFileTimeUtc().ToString()} catch {}; try {$window=[int64]$p.MainWindowHandle -ne 0} catch {}
 $key=[string]$p.Id
 [pscustomobject]@{pid=$p.Id;parent=[int]$parents[$key];name=$p.ProcessName;path=$path;session=$p.SessionId;started=$started;window=$window;ram=[double]$p.WorkingSet64/1MB;privateRam=$(if($priv.ContainsKey($key)){$priv[$key]}else{$null});vram=$(if($gpuKnown){[double]$gpu[$key]}else{$null})}
})
$free=$null; try {$raw=& nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits 2>$null; if($LASTEXITCODE -eq 0){$free=($raw | ForEach-Object {[double]$_.Trim()}|Measure-Object -Sum).Sum}} catch {}
[pscustomobject]@{session=$session;rows=$rows;gpuFree=$free} | ConvertTo-Json -Depth 4 -Compress
`;
export async function desktopInventory():Promise<Inventory>{
  if(process.platform!=="win32") return {session:-1,rows:[],gpuFree:null};
  const inv=JSON.parse(await powershell(head+inventoryScript)) as Inventory;
  if(inv.gpuFree===null) try {
    const {stdout}=await run("C:\\Windows\\System32\\nvidia-smi.exe",["--query-gpu=memory.free","--format=csv,noheader,nounits"],{encoding:"utf8",windowsHide:true,timeout:3500});
    const values=stdout.trim().split(/\r?\n/).map(x=>Number(x.trim()));
    if(stdout.trim()&&values.every(Number.isFinite))inv.gpuFree=values.reduce((s,x)=>s+x,0);
  }catch{/* GPU free memory is unknown, not zero. */}
  return inv;
}
function dataScript(data:unknown){return "$data=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"+Buffer.from(JSON.stringify(data)).toString("base64")+"')));\n";}
const identityScript=String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

public static class DesktopMemoryProcessOwner {
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(SafeProcessHandle process, uint access, out IntPtr token);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    public static bool IsCurrentUser(Process process) {
        const uint TokenQuery = 8;
        IntPtr token;
        if (!OpenProcessToken(process.SafeHandle, TokenQuery, out token)) return false;
        try {
            using (var owner = new WindowsIdentity(token))
            using (var current = WindowsIdentity.GetCurrent()) {
                return owner.User != null && owner.User.Equals(current.User);
            }
        } finally {
            CloseHandle(token);
        }
    }
}
'@
$desktopSession=(Get-Process -Id $PID).SessionId
function Same-Process($x) {
 try {
  $p=Get-Process -Id $x.pid -ErrorAction Stop
  if($p.SessionId -ne $desktopSession -or $desktopSession -eq 0 -or ![DesktopMemoryProcessOwner]::IsCurrentUser($p)){return $null}
  if($p.Path -ne $x.path -or $p.StartTime.ToFileTimeUtc().ToString() -ne $x.started){return $null}
  return $p
 } catch {return $null}
}
`;
const closeScript=identityScript+String.raw`
$accepted=@()
foreach($x in @($data)) {
 $p=Same-Process $x
 if($p -and $p.MainWindowHandle -ne 0){try {if($p.CloseMainWindow()){$accepted+=[int]$x.pid}} catch {}}
}
ConvertTo-Json -InputObject @($accepted) -Compress
`;
const backgroundScript=identityScript+String.raw`
$accepted=@()
foreach($group in @($data)) {
 $verified=@()
 $all=@(Get-Process -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $desktopSession -and $_.ProcessName -eq $group.name})
 $matching=@($all | Where-Object {try {$_.Path -eq $group.path} catch {$false}})
 if($matching.Count -ne @($group.processes).Count){continue}
 foreach($x in @($group.processes)) {
  $p=Same-Process $x
  if($p -and $p.MainWindowHandle -eq 0){$verified+=$p}
 }
 if($verified.Count -ne $matching.Count -or $verified.Count -eq 0){continue}
 foreach($p in $verified){try {if($p.MainWindowHandle -eq 0){Stop-Process -InputObject $p -ErrorAction Stop;$accepted+=$p.Id}} catch {}}
}
ConvertTo-Json -InputObject @($accepted) -Compress
`;
const startScript=String.raw`
$accepted=@()
foreach($x in @($data)) {
 try {
  if($x.appId) {
   if(@(Get-StartApps | Where-Object AppID -eq $x.appId).Count -ne 1){continue}
   Start-Process explorer.exe -ArgumentList ("shell:AppsFolder\"+$x.appId) -ErrorAction Stop
  } elseif(Test-Path -LiteralPath $x.path -PathType Leaf) {
   Start-Process -FilePath $x.path -WorkingDirectory ([IO.Path]::GetDirectoryName($x.path)) -ErrorAction Stop
  } else {continue}
  $accepted+=$x.id
 } catch {}
}
ConvertTo-Json -InputObject @($accepted) -Compress
`;
function parseArray<T>(s:string):T[]{const p=JSON.parse(s);return Array.isArray(p)?p:[];}
export async function closeDesktopWindows(rows:Proc[]):Promise<number[]>{
  return rows.length?parseArray<number>(await powershell(head+dataScript(rows)+closeScript)):[];
}
async function closeBackground(items:Item[]):Promise<number[]>{
  const verified=items.filter(i=>i.eligible&&i.backgroundCapable&&ruleFor(i.name,i.path)?.background&&!i.processes.some(p=>p.window||!p.started));
  return verified.length?parseArray<number>(await powershell(head+dataScript(verified)+backgroundScript)):[];
}
async function restartDesktopApps(items:RecordItem[]):Promise<string[]>{
  return items.length?parseArray<string>(await powershell(head+dataScript(items)+startScript)):[];
}
export type DesktopMemoryRuntime = {
  available:()=>boolean; inventory:()=>Promise<Inventory>; close:(rows:Proc[])=>Promise<number[]>;
  background:(items:Item[])=>Promise<number[]>; start:(items:RecordItem[])=>Promise<string[]>; wait:(ms:number)=>Promise<void>;
};
const runtime:DesktopMemoryRuntime={available:()=>process.platform==="win32",inventory:desktopInventory,close:closeDesktopWindows,background:closeBackground,start:restartDesktopApps,wait:ms=>new Promise(r=>setTimeout(r,ms))};
export function selectDesktopItems(items:Item[],p:Preferences):Item[]{
  return items.filter(i=>{
    const risk=p.labels[i.id]??i.risk;
    if(!i.eligible||i.risk==="protected"||p.excluded.includes(i.id)||["protected","unknown"].includes(risk))return false;
    if(i.risk==="high"||risk==="high")return p.selected.includes(i.id)&&p.highSelected.includes(i.id)&&p.profile==="custom";
    return i.explicit&&!p.selected.includes(i.id)?false:p.profile==="custom"?p.selected.includes(i.id):p.profile==="light"?i.risk==="low":true;
  });
}
const cleanIds=(x:unknown)=>Array.isArray(x)?[...new Set(x.filter((v):v is string=>typeof v==="string"&&/^[a-f0-9]{24}$/.test(v)))].slice(0,1000):[];
export function cleanDesktopPreferences(input:unknown):Preferences{
  const p=(input??{}) as Partial<Preferences>;
  const labels:Record<string,Risk>={};
  for(const [id,v] of Object.entries(p.labels??{}).slice(0,1000)) if(/^[a-f0-9]{24}$/.test(id)&&["low","medium","high","protected","unknown"].includes(v))labels[id]=v;
  return {enabled:p.enabled===true,profile:p.profile==="maximum"||p.profile==="custom"?p.profile:"light",selected:cleanIds(p.selected),excluded:cleanIds(p.excluded),backgroundSelected:cleanIds(p.backgroundSelected),highSelected:cleanIds(p.highSelected),labels};
}
export class DesktopMemoryProfile {
  private chain=Promise.resolve();
  constructor(private store:Pick<AgentOpsStore,"readState"|"writeState">,private io:DesktopMemoryRuntime=runtime){}
  private async load(){const s=await this.store.readState<State>(STATE,defaultState());return {...s,preferences:cleanDesktopPreferences(s.preferences)};}
  private save(s:State){return this.store.writeState(STATE,s);}
  private serial<T>(fn:()=>Promise<T>):Promise<T>{
    const next=this.chain.then(fn,fn);this.chain=next.then(()=>undefined,()=>undefined);return next;
  }
  async status(){
    const s=await this.load(),inv=await this.io.inventory(),items=groupDesktopProcesses(inv);
    return {preferences:s.preferences,snapshot:s.snapshot,last:s.last??[],items,plan:selectDesktopItems(items,s.preferences).map(i=>i.id),freeRam:freemem()/2**20,totalRam:totalmem()/2**20,gpuFree:inv.gpuFree};
  }
  configure(input:unknown){return this.serial(async()=>{const s=await this.load();s.preferences=cleanDesktopPreferences(input);await this.save(s);return s.preferences;});}
  enter(){return this.serial(async()=>{
    const s=await this.load(); if(!s.preferences.enabled||s.snapshot||!this.io.available())return s.snapshot?.results??[];
    return (await this.closeSelected(s)).results;
  });}
  release(input:unknown){return this.serial(async()=>{
    const s=await this.load();
    if(s.snapshot)return {preferences:s.preferences,saved:false,attempted:0,closed:0,results:["Сначала нажми «Вернуть приложения», чтобы завершить предыдущую выгрузку."]};
    s.preferences=cleanDesktopPreferences(input);
    await this.save(s);
    const result=this.io.available()?await this.closeSelected(s):{attempted:0,closed:0,results:["Выгрузка приложений доступна в интерактивной сессии Windows."]};
    return {preferences:s.preferences,saved:true,...result};
  });}
  private async closeSelected(s:State){
    const inv=await this.io.inventory(),items=selectDesktopItems(groupDesktopProcesses(inv),s.preferences);
    const snap:Snapshot={at:new Date().toISOString(),before:freemem()/2**20,gpuBefore:inv.gpuFree,items:[],results:[]};
    const windows:Proc[]=[],background:Item[]=[];
    if(inv.session<=0)snap.results.push("Сервер не видит интерактивную сессию Windows.");
    else if(!items.length)snap.results.push("В этом профиле нет выбранных запущенных приложений.");
    for(const i of items){
      const rule=ruleFor(i.name,i.path);
      if(!rule)continue;
      const w=i.processes.filter(p=>p.window&&p.started);
      const canCloseInBackground=i.risk!=="high"&&s.preferences.labels[i.id]!=="high"&&i.backgroundCapable&&i.processes.every(p=>!p.window&&p.started);
      const mayBackground=!w.length&&canCloseInBackground&&s.preferences.backgroundSelected.includes(i.id);
      if(!w.length&&!mayBackground){
        if(i.processes.some(p=>p.window))snap.results.push(i.name+": не удалось подтвердить время запуска процесса.");
        else if(canCloseInBackground)snap.results.push(i.name+": фоновое завершение не разрешено. Доступна галочка «Разрешить завершение без окна».");
        else snap.results.push(i.name+": нет окна для штатного выхода. Открой окно приложения и повтори.");
        continue;
      }
      snap.items.push({id:i.id,kind:rule.kind,path:i.path,name:i.name,session:inv.session,state:"pending",...(rule.appId?{appId:rule.appId}:{})});
      if(w.length)windows.push(...w);else background.push(i);
    }
    const attempted=snap.items.length;
    if(!attempted){
      s.last=snap.results;
      await this.save(s);
      return {attempted,closed:0,results:snap.results};
    }
    // Write the intended actions before touching any process. Only acknowledged and absent groups become closed.
    s.snapshot=snap;await this.save(s);
    const accepted=new Set<number>();
    if(windows.length)try {for(const pid of await this.io.close(windows))accepted.add(pid);} catch {snap.results.push("Команда штатного закрытия не подтверждена.");}
    if(background.length)try {for(const pid of await this.io.background(background))accepted.add(pid);} catch {snap.results.push("Команда фонового завершения не подтверждена.");}
    await this.io.wait(3000);
    const after=await this.io.inventory(),remaining=new Set(groupDesktopProcesses(after).map(i=>i.id));
    snap.items=snap.items.filter(i=>{
      const target=items.find(x=>x.id===i.id)!;
      if(!remaining.has(i.id)&&target.processes.some(p=>accepted.has(p.pid))){i.state="closed";snap.results.push(i.name+": закрыто");return true;}
      snap.results.push(i.name+": "+(remaining.has(i.id)?"осталось запущено; не форсирую":"закрытие нами не подтверждено; не восстанавливаю автоматически"));return false;
    });
    snap.after=freemem()/2**20;snap.gpuAfter=after.gpuFree;
    s.last=snap.results;if(!snap.items.length)s.snapshot=undefined;
    await this.save(s);
    return {attempted,closed:snap.items.length,results:snap.results};
  }
  leave(){return this.serial(async()=>{
    const s=await this.load(),snap=s.snapshot;if(!snap)return [];
    const inv=await this.io.inventory(),running=new Set(groupDesktopProcesses(inv).map(i=>i.id));
    const launch:RecordItem[]=[],results:string[]=[];
    const retry:RecordItem[]=[];
    for(const i of snap.items){
      if(i.state!=="closed"){results.push(i.name+": предыдущая операция прервалась; закрытие не подтверждено, автоматический запуск пропущен");continue;}
      if(running.has(i.id)){results.push(i.name+": уже работает");continue;}
      const rule=ruleFor(i.name,i.path);
      if(i.session!==inv.session||inv.session<=0||!rule||rule.kind!==i.kind||rule.appId!==i.appId||idFor(i.path,i.name,i.session)!==i.id){results.push(i.name+": путь или сессия не подтверждены; оставлено для восстановления вручную");retry.push(i);continue;}
      launch.push(i);
    }
    if(launch.length){
      try{await this.io.start(launch);await this.io.wait(3000);}catch{results.push("Команда запуска не подтверждена.");}
      const after=groupDesktopProcesses(await this.io.inventory());
      for(const i of launch){
        const exists=after.some(x=>x.id===i.id||(i.appId&&x.kind===i.kind&&x.processes.some(p=>p.session===inv.session)));
        if(exists)results.push(i.name+": снова запущено");else{results.push(i.name+": запуск не подтверждён, снимок сохранён");retry.push(i);}
      }
    }
    snap.items=retry;s.last=results;if(!retry.length)s.snapshot=undefined;else snap.results=results;
    await this.save(s);return results;
  });}
}
