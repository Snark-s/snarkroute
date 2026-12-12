import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { readFile, realpath, writeFile, copyFile, rename, unlink, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { win32 } from "node:path";
import { randomUUID } from "node:crypto";
import { unrealGateway } from "./unreal-mcp";
const exec=promisify(execFile);
export const UE_ENGINE_PLUGIN = "I:/UE/UE_5.8/Engine/Plugins/Marketplace/UEAgent/UEAgent.uplugin";
export type EditorProcess={Id:number;Path?:string;MainWindowTitle?:string};
export async function unrealProcesses():Promise<EditorProcess[]> {
 if(process.platform!=="win32")return [];
 const {stdout}=await exec("powershell.exe",["-NoProfile","-NonInteractive","-Command","[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; @(Get-Process UnrealEditor -ErrorAction SilentlyContinue | Select-Object Id,Path,MainWindowTitle) | ConvertTo-Json -Compress"],{timeout:10000,windowsHide:true,maxBuffer:100000});
 if(!stdout.trim())return [];
 const v=JSON.parse(stdout);
 return (Array.isArray(v)?v:[v]).filter(x=>x&&Number.isInteger(x.Id));
}
type Plugin={Name:string;Enabled?:boolean;[key:string]:unknown};
type UProject={EngineAssociation?:string;Plugins?:Plugin[];[key:string]:unknown};
export function enableProjectPlugins(doc: UProject):UProject {
 if(typeof doc.EngineAssociation!=="string"||!/^5\.8(?:\.\d+)?$/.test(doc.EngineAssociation))throw new Error("Проект не привязан к UE 5.8. Сначала выбери 5.8 через Switch Unreal Engine version; автоматическую миграцию не выполняем.");
 if(doc.Plugins!==undefined&&(!Array.isArray(doc.Plugins)||doc.Plugins.some(p=>!p||typeof p.Name!=="string")))throw new Error("Некорректный список Plugins");
 const plugins=(doc.Plugins??[]).map(p=>({...p}));
 for(const name of ["UEAgent","ModelContextProtocol","AllToolsets"]){
  const matches=plugins.filter(p=>p.Name.toLowerCase()===name.toLowerCase());
  if(matches.length>1)throw new Error("Duplicate plugin "+name);
  if(matches.length)matches[0].Enabled=true;else plugins.push({Name:name,Enabled:true});
 }
 return {...doc,Plugins:plugins};
}
let preparing=false;
export async function prepareUnrealProject(input:string) {
 if(preparing)throw new Error("Уже выполняется подготовка проекта");
 preparing=true;
 try {
  if(process.platform!=="win32")throw new Error("Подготовка доступна на Windows");
  if(!/^[A-Za-z]:[\\/]/.test(input)||!input.toLowerCase().endsWith(".uproject")||input.length>1024)throw new Error("Укажи полный локальный путь к .uproject");
  if((await unrealProcesses()).length)throw new Error("Сначала закрой Unreal Editor, чтобы безопасно изменить конфигурацию проекта");
  const path=await realpath(input);
  if(!/^[A-Za-z]:[\\/]/.test(path)||!path.toLowerCase().endsWith(".uproject"))throw new Error("Недопустимый путь проекта");
  if(!existsSync(UE_ENGINE_PLUGIN))throw new Error("Общий UEAgent для 5.8 не установлен");
  const raw=await readFile(path,"utf8");
  if(raw.length>1000000)throw new Error("Слишком большой .uproject");
  const doc=JSON.parse(raw.replace(/^\uFEFF/,"")) as UProject;
  const result=enableProjectPlugins(doc);
  if(JSON.stringify(doc)===JSON.stringify(result))return {path,changed:false};
  const backup=path+".snarkroute-"+randomUUID()+".bak";
  const temp=path+".snarkroute-"+randomUUID()+".tmp";
  await copyFile(path,backup,constants.COPYFILE_EXCL);
  try {
   await writeFile(temp,JSON.stringify(result,null,2)+"\n",{flag:"wx"});
   if((await unrealProcesses()).length||await readFile(path,"utf8")!==raw)throw new Error("Проект изменился или редактор запущен; запись отменена");
   await rename(temp,path);
  } finally {await unlink(temp).catch(()=>undefined);}
  return {path,changed:true,backup};
 } finally {preparing=false;}
}
export async function selectLiveUnrealProject(project:string) {
 if(process.platform!=="win32")throw new Error("Unreal project selection is available on Windows");
 const root=await realpath(project);
 const files=(await readdir(root,{withFileTypes:true})).filter(f=>f.isFile()&&f.name.toLowerCase().endsWith(".uproject"));
 if(files.length!==1)throw new Error("В папке подключённого проекта должен быть ровно один .uproject; неоднозначная идентификация");
 const selection=await unrealGateway.selectProject(project);
 const epic=await (async()=>{
  if((await unrealProcesses()).length!==1)return {ok:false,reason:"Epic autostart skipped: multiple or unknown editors"};
  return unrealGateway.ensureEpic(project);
 })().catch(e=>({ok:false,reason:String(e)}));
 return {...selection,epic};
}
export async function unrealWorkshopStatus(){
 const [connection,editors]=await Promise.all([unrealGateway.status(),unrealProcesses().then(editors=>({editors})).catch(e=>({editors:[],processError:String(e)}))]);
 return {...connection,...editors,globalPlugin:existsSync(UE_ENGINE_PLUGIN),enginePluginPath:UE_ENGINE_PLUGIN,portMode:"one_connected_editor",selectionLifetime:"until server restart or revoke"};
}
