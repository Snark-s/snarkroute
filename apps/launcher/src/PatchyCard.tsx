import { humanError } from "./workshopResource";
import { useEffect, useState } from "react";
import { Layers, LoaderCircle, ArrowUpRight } from "lucide-react";
import { ownerHeaders } from "./AgentOpsPanel";
export function PatchyCard({apiBase}:{apiBase:string}) {
  const [status,setStatus] = useState<{installed:boolean;stage:string;mode:string}>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  useEffect(() => {
    let active=true;
    fetch(apiBase+"/api/system/apps/patchy/status").then(r=>{if(!r.ok)throw new Error("HTTP "+r.status);return r.json();}).then(s=>{if(active)setStatus(s);}).catch(e=>{if(active)setError(humanError(e));});
    return ()=>{active=false;};
  },[apiBase]);
  async function open() {
    setBusy(true);setError("");
    try { const response=await fetch(apiBase+"/api/system/apps/patchy/open",{method:"POST",headers:await ownerHeaders()}); if(!response.ok)throw new Error("HTTP "+response.status); }
    catch(e){setError(humanError(e));} finally{setBusy(false);}
  }
  return <div className="appCard violet">
    <button type="button" className="cardMain" onClick={()=>void open()} disabled={busy||!status?.installed} aria-label="Открыть Patchy" title={error||undefined}>
      <span className="cardGlow" />
      <span className="appIcon"><Layers/></span>
      <span className="appCopy"><strong>Patchy</strong><small>Редактор PSD / PSB · локальный MCP</small></span>
      <span className="cardFooter"><span className="status">{error?"Ошибка открытия":busy?"Открываю…":status?status.installed?"Открыть":"Не установлен":"Проверка…"}</span>{busy?<LoaderCircle className="spin"/>:<ArrowUpRight/>}</span>
    </button>
  </div>;
}
