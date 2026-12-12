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
  return <div className="appCard violet"><button type="button" className="cardMain" onClick={()=>void open()} disabled={busy||!status?.imageReady && !status?.running}>
    <span className="cardGlow"/><span className="appIcon"><BrainCircuit/></span><span className="appCopy"><strong>DK NEURO</strong><small>3D-лаборатория LLM · браузерный режим</small></span>
    <span className="cardFooter"><span className="status">{busy?"Запуск…":status?.running?"Открыть":status?.imageReady?"Запустить":status?.installed?"Образ не готов":"Проверка установки"}</span>{busy?<LoaderCircle className="spin"/>:<ArrowUpRight/>}</span>
  </button>{error?<p role="alert">{error}</p>:null}</div>;
}
