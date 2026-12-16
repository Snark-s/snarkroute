import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { repoRoot } from "../../server-paths";
import { normalizeGithubUrl } from "./github";
import type { TelegramSource, TelegramMessage } from "./telegram";

const result = z.object({ok:z.literal(true),title:z.string().max(300),cursor:z.number().int().nonnegative(),more:z.boolean(),messages:z.array(z.object({id:z.number().int().positive(),date:z.string().nullable(),text:z.string().max(1500),links:z.array(z.string().max(4096)).max(20)})).max(100)});
const reasons:Record<string,string> = {NOT_CONFIGURED:"Нужна настройка Telegram: запусти connect-radar-telegram.cmd.",LOGIN_REQUIRED:"Требуется повторный вход в отдельный Telegram-сеанс.",NOT_MEMBER:"Аккаунт не состоит в выбранной группе. Вступи вручную.",NOT_GROUP:"Адрес не является группой Telegram.",GROUP_NOT_ALLOWED:"Группа не разрешена в локальном сеансе; подключи её вручную.",ModuleNotFoundError:"Не установлен Telethon."};
export function groupResult(raw:unknown, source:TelegramSource) {
  const parsed=result.safeParse(raw);
  if(!parsed.success){
    const code=(raw as {error?:unknown}|null)?.error;
    throw new Error(typeof code==="string" ? reasons[code]??("Telegram API: "+( /^[A-Za-z_]+$/.test(code)?code:"ошибка")) : "Некорректный ответ Telegram API.");
  }
  const value=parsed.data, old=source.cursor.post??0;
  if(value.cursor<old || value.messages.some(m=>m.id<=old||m.id>value.cursor) || new Set(value.messages.map(m=>m.id)).size!==value.messages.length || value.cursor!==Math.max(old,...value.messages.map(m=>m.id)))throw new Error("Некорректный курсор группы Telegram.");
  const messages:TelegramMessage[]=value.messages.sort((a,b)=>a.id-b.id).map(m=>({key:source.handle+"/"+m.id,post:m.id,date:m.date,text:m.text,links:[...new Set(m.links.flatMap(url=>{try{const u=new URL(url);if(!["http:","https:"].includes(u.protocol)||u.username||u.password||/^(?:www\.)?(?:t\.me|telegram\.me|telegram\.org)$/i.test(u.hostname))return [];try{return [normalizeGithubUrl(url).canonicalUrl]}catch{return [u.toString()]}}catch{return []}}))]}));
  return {title:value.title,messages,cursor:{...source.cursor,post:value.cursor},overflow:value.more?[value.cursor]:[],diagnostics:{postsSeen:messages.length,threadsSeen:0,commentsSeen:0,newMessages:messages.length,newLinks:messages.reduce((sum,m)=>sum+m.links.length,0)}};
}
export async function readTelegramGroup(source:TelegramSource) {
  if(!/^(?:[A-Za-z][A-Za-z0-9_]{3,31}|c\/[1-9][0-9]{0,14})$/.test(source.handle))throw new Error("Некорректный адрес группы Telegram.");
  const home=process.env.SNARKROUTE_RADAR_TELEGRAM_HOME||join(process.env.LOCALAPPDATA||homedir(),"SnarkRoute","TechRadarTelegram");
  const python=join(home,"venv",process.platform==="win32"?"Scripts":"bin",process.platform==="win32"?"python.exe":"python");
  if(!existsSync(python))throw new Error(reasons.NOT_CONFIGURED);
  const raw=await new Promise<unknown>((resolve,reject)=>execFile(python,[join(repoRoot,"apps","server","scripts","radar-telegram-group.py"),"read",source.handle,"--cursor",String(source.cursor.post??0)],{windowsHide:true,timeout:60000,maxBuffer:2*1024*1024,encoding:"utf8",env:{...process.env,PYTHONUTF8:"1",PYTHONIOENCODING:"utf-8"}},(error,stdout)=>{
    try{resolve(JSON.parse(stdout.trim()));}catch{reject(new Error(error?"Telegram API: процесс чтения завершился ошибкой или тайм-аутом.":"Telegram API: некорректный ответ."))}
  }));
  return groupResult(raw,source);
}
