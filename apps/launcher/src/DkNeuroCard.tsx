import { useWorkshopActive } from "./workshopActivity";
import { useEffect, useState } from "react";
import { BrainCircuit, ArrowUpRight, LoaderCircle } from "lucide-react";
import { ownerHeaders, requestOwnerLogin } from "./AgentOpsPanel";
type Status = { installed: boolean; imageReady: boolean; running: boolean; url: string; backend: boolean };
export function DkNeuroCard({apiBase}:{apiBase:string}) {
  const [status,setStatus]=useState<Status>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function refresh() {
    try { const r=await fetch(apiBase+"/api/system/apps/dk-neuro/status"); if(!r.ok)throw Error("HTTP "+r.status);setStatus(await r.json()); }
    catch {setStatus(undefined);}
  }
  const pollingActive = useWorkshopActive();
  useEffect(()=>{ if (!pollingActive) return;void refresh();const id=setInterval(()=>void refresh(),60000);return()=>clearInterval(id);},[apiBase, pollingActive]);
  async function open() {
    if(status?.running){window.open("http://127.0.0.1:5187/","_blank","noopener,noreferrer");return;}
    setBusy(true);setError("");
    // Open only the fixed local address after the server confirms readiness.
    try {const r=await fetch(apiBase+"/api/system/apps/dk-neuro/start",{method:"POST",headers:await ownerHeaders()});const data=await r.json();if(r.status===401||r.status===403){await requestOwnerLogin();throw Error("Войди как владелец и повтори запуск.");}if(!r.ok||!data.ok)throw Error(data.error||"HTTP "+r.status);window.open("http://127.0.0.1:5187/","_blank","noopener,noreferrer");}
    catch(e){setError(String(e));}finally{setBusy(false);void refresh();}
  }
  return <div className="appCard violet"><button type="button" className="cardMain" onClick={()=>{window.location.href="/dk-neuro";}}>
    <span className="cardGlow"/><span className="appIcon"><BrainCircuit/></span><span className="appCopy"><strong>Карта Мастерской</strong><small>Задачи, исполнители и связи в реальном времени</small></span>
    <span className="cardFooter"><span className="status">Открыть карту</span><ArrowUpRight/></span>
  </button><div style={{padding:"8px 12px"}}>
    {status?.running?<a href="http://127.0.0.1:5187/" target="_blank" rel="noreferrer" style={{color:"inherit"}}>DK NEURO ↗</a>:<button type="button" disabled={busy||!status?.imageReady} onClick={()=>void open()} style={{background:"none",border:0,padding:0,color:"inherit",textDecoration:"underline",font:"inherit",cursor:busy||!status?.imageReady?"default":"pointer"}}>{busy?"Запуск DK NEURO…":"DK NEURO ↗"}{busy?<LoaderCircle className="spin" size={12}/>:null}</button>}
    {error?<p role="alert">{error}</p>:null}
  </div></div>;
}
