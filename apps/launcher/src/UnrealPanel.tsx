import { humanError } from "./workshopResource";
import { useState, useEffect } from "react";
import { ArrowLeft, ArrowUpRight, Box, CheckCircle2, Circle } from "lucide-react";
import { ownerHeaders, requestOwnerLogin } from "./AgentOpsPanel";
type Status = {globalPlugin:boolean;enginePluginPath:string;ueagent:{ok:boolean;project?:string;error?:string};epic:{ok:boolean;error?:string};selectedProject:string|null;canEdit:boolean;editors:{Id:number;Path?:string;MainWindowTitle?:string}[];processError?:string};
async function call<T>(apiBase:string,path="",data?:unknown):Promise<T>{
 const headers=await ownerHeaders();
 const res=await fetch(apiBase+"/api/agent-ops/unreal"+path,{method:data===undefined?"GET":"POST",headers:{...headers,...(data===undefined?{}:{"Content-Type":"application/json"})},...(data===undefined?{}:{body:JSON.stringify(data)}),signal:AbortSignal.timeout(45000)});
 const body=await res.json();if(!res.ok||body.ok===false)throw Error(body.error??"HTTP "+res.status);return body;
}
export function UnrealCard(){
 return <div className="appCard cyan"><button type="button" className="cardMain" onClick={()=>{location.href="/unreal";}}><span className="cardGlow"/><span className="appIcon"><Box/></span><span className="appCopy"><strong>Unreal Engine</strong><small>Проекты, UEAgent, управление сценами</small></span><span className="cardFooter"><span className="status"><Circle/> MCP · UE 5.8</span><ArrowUpRight/></span></button></div>;
}
export function UnrealPage({apiBase}:{apiBase:string}){
 const [s,setS]=useState<Status>(),[path,setPath]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
 async function refresh(){setBusy(true);setError("");try{setS(await call<Status>(apiBase));}catch(e){setError(humanError(e));}finally{setBusy(false);}}
 useEffect(()=>{document.title="Unreal Engine · Мастерская";void refresh();},[apiBase]);
 async function action(endpoint:string,body:unknown){setBusy(true);setError("");setNotice("");try{const result=await call<{backup?:string;changed?:boolean}>(apiBase,endpoint,body);setNotice(endpoint==="/prepare"?(result.changed?"Плагины включены. Резервная копия: "+result.backup:"Плагины уже включены."):endpoint==="/select"?"Редактирование разрешено.":"Доступ отозван.");setS(await call<Status>(apiBase));}catch(e){setError(humanError(e));}finally{setBusy(false);}}
 const connected=s?.ueagent.project;
 return <main className="launcherPage workshopHome">
 <header className="workshopHeader"><div className="workshopMasthead"><a href="/"><ArrowLeft/> Мастерская</a><h1>Unreal Engine</h1><button disabled={busy} onClick={()=>void refresh()}>Обновить</button></div></header>
 {error&&<div className="errorBanner">{error} <button onClick={()=>void requestOwnerLogin().catch(e=>setError(humanError(e)))}>Войти как владелец</button></div>}
 {notice&&<p>{notice}</p>}
 <section className="opsTask" style={{padding:20,marginTop:16}}>
 <h2>Подключение к UE 5.8</h2>
 <p>{s?.globalPlugin?<><CheckCircle2 size={16}/> Общий UEAgent установлен</>: "UEAgent: "+(s?"нет установки":"проверка")}</p>
 <p>UEAgent: {s?.ueagent.ok?"подключён":"не подключён"} · Epic MCP: {s?.epic.ok?"подключён":"не подключён"}</p>
 <p>Подключённый проект: <strong>{connected??"нет"}</strong></p>
 <p>Редактирование: <strong>{s?.canEdit?"разрешено":"запрещено"}</strong></p>
 <p>Выбранный проект: {s?.selectedProject??"нет"}</p>
 <button disabled={busy||!connected||s?.canEdit} onClick={()=>connected&&window.confirm("Разрешить агентам изменять созданные ими объекты и ассеты в проекте "+connected+"?")&&void action("/select",{project:connected})}>Разрешить редактирование</button>{" "}
 <button disabled={busy||!s?.selectedProject} onClick={()=>void action("/revoke",{})}>Отозвать доступ</button>
 <h3>Открытые редакторы</h3>
 {s?.editors.length?s.editors.map(e=><p key={e.Id}>{e.MainWindowTitle||"Unreal Editor"} · PID {e.Id}</p>):<p>Нет обнаруженных редакторов.</p>}
 {s?.processError&&<p>{s.processError}</p>}
 <p>Один подключённый редактор на общих MCP-портах. Если открыт другой проект, закрой редактор, занимающий порт, и открой нужный. Разрешение действует до отзыва или перезапуска Снаркроута.</p>
 </section>
 <section className="opsTask" style={{padding:20,marginTop:16}}>
 <h2>Подключить новый проект</h2><p>Закрой Unreal, укажи полный путь к файлу проекта UE 5.8. Мастерская включит плагины и сохранит резервную копию .uproject. Затем открой проект в Unreal, обнови статус и разреши редактирование.</p>
 <input style={{width:"100%",boxSizing:"border-box"}} value={path} onChange={e=>setPath(e.target.value)} placeholder="Y:/Проекты/Film/Film.uproject"/>
 <p><button disabled={busy||!path.trim()} onClick={()=>window.confirm("Включить UEAgent, Unreal MCP и AllToolsets в "+path+"?")&&void action("/prepare",{path:path.trim()})}>Подключить проект</button></p>
 <p>Для Epic MCP при необходимости запусти в консоли Unreal: <code>ModelContextProtocol.StartServer 8000</code>.</p>
 </section></main>;
}
