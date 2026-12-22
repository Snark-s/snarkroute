import { humanError } from "./workshopResource";
import { useEffect, useState } from "react";
import { Box, LoaderCircle, ArrowUpRight, ArrowLeft } from "lucide-react";
import { ownerHeaders } from "./AgentOpsPanel";
type Result = { id:string; mode:string; blend?:string; answer?:string };
export function WvyCard({apiBase}:{apiBase:string}) {
  const [installed,setInstalled]=useState<boolean>();
  useEffect(()=>{let active=true;fetch(apiBase+"/api/system/apps/wvy/status").then(r=>{if(!r.ok)throw new Error("HTTP "+r.status);return r.json();}).then(r=>{if(active)setInstalled(r.installed);}).catch(()=>{if(active)setInstalled(false);});return()=>{active=false;};},[apiBase]);
  return <div className="appCard violet">
    <button type="button" className="cardMain" onClick={()=>{location.href="/wvy";}} aria-label="Открыть WVY Blender 5m">
      <span className="cardGlow" />
      <span className="appIcon"><Box/></span>
      <span className="appCopy"><strong>WVY Blender 5m</strong><small>Текст → редактируемая 3D-сцена · CPU</small></span>
      <span className="cardFooter"><span className="status">{installed===undefined?"Проверка…":installed?"Открыть":"Не установлен"}</span><ArrowUpRight/></span>
    </button>
  </div>;
}
export function WvyPage({apiBase}:{apiBase:string}) {
  const [installed,setInstalled]=useState<boolean>();
  const [prompt,setPrompt]=useState("");
  const [result,setResult]=useState<Result>();
  const [previous,setPrevious]=useState<string>();
  const [edit,setEdit]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{let active=true;fetch(apiBase+"/api/system/apps/wvy/status").then(r=>{if(!r.ok)throw new Error("HTTP "+r.status);return r.json();}).then(r=>{if(active)setInstalled(r.installed);}).catch(e=>{if(active)setError(humanError(e));});return()=>{active=false;};},[apiBase]);
  async function generate(){
    setBusy(true);setError("");
    try { const r=await fetch(apiBase+"/api/system/apps/wvy/generate",{method:"POST",headers:{...await ownerHeaders(),"Content-Type":"application/json"},body:JSON.stringify({prompt,previousId:edit?previous:undefined})});const data=await r.json();if(!r.ok)throw new Error(data.error||"HTTP "+r.status);setResult(data);if(data.mode==="scene")setPrevious(data.id); }
    catch(e){setError(humanError(e));}finally{setBusy(false);}
  }
  useEffect(()=>{document.title="WVY Blender 5m · Мастерская";},[]);
  return <main className="launcherPage emberWorkspace">
    <header className="emberWorkspaceHeader">
      <button type="button" className="emberBack" onClick={()=>{location.href="/";}}><ArrowLeft size={18}/> Мастерская</button>
      <div className="emberIdentity"><span className="appIcon"><Box/></span><div><h1>WVY Blender 5m</h1><p>Локальный генератор редактируемых 3D-сцен</p></div></div>
    </header>
    <div className="emberPageBody"><section className="appCard violet bridgeCard"><div className="cardMain bridgeMain">
    <span className="bridgeHead"><span className="appIcon"><Box/></span><span className={"bridgeBadge "+(installed?"running":"checking")}>{installed===undefined?"Проверка…":installed?"Установлен":"Не установлен"}</span></span>
    <span className="appCopy"><strong>WVY Blender 5m</strong><small>Текст → редактируемая 3D-сцена · CPU</small></span>
    <textarea aria-label="Описание сцены" placeholder="A fox jumping over a blue car" value={prompt} maxLength={500} onChange={e=>setPrompt(e.target.value)} rows={3}/>
    {previous?<label><input type="checkbox" checked={edit} onChange={e=>setEdit(e.target.checked)}/> Изменить предыдущую сцену</label>:null}
    <button type="button" disabled={busy||!installed||!prompt.trim()} onClick={()=>void generate()}>{busy?<LoaderCircle className="spin"/>:"Создать сцену"}</button>
    {result?.blend?<small style={{overflowWrap:"anywhere"}}>{result.blend}</small>:null}
    {result?.answer?<small>{result.answer}</small>:null}
    {error?<p className="bridgeNotice">{error}</p>:null}
    <small>Английский промпт. Процедурные объекты. Лицензия автора не указана.</small>
  </div></section></div></main>;
}
