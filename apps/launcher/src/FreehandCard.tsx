import { humanError } from "./workshopResource";
import { useEffect, useState } from "react";
import { Terminal, LoaderCircle, ArrowUpRight, ArrowLeft } from "lucide-react";
import { ownerHeaders, requestOwnerLogin } from "./AgentOpsPanel";
type Status = { installed: boolean; dockerReady: boolean; imageReady: boolean };
type Action = "build" | "login" | "open";
export function FreehandCard() {
  return <div className="appCard violet"><button type="button" className="cardMain" onClick={()=>{location.href="/freehand";}}>
    <span className="cardGlow"/><span className="appIcon"><Terminal/></span><span className="appCopy"><strong>Freehand</strong><small>Свободный агент · экспериментальный контейнер</small></span>
    <span className="cardFooter"><span className="status">Открыть</span><ArrowUpRight/></span>
  </button></div>;
}
export function FreehandPage({apiBase}:{apiBase:string}) {
  const [status,setStatus]=useState<Status>();
  const [busy,setBusy]=useState<Action>();
  const [message,setMessage]=useState("");
  const [needsOwner,setNeedsOwner]=useState(false);
  async function refresh() {
    try { const r=await fetch(apiBase+"/api/system/apps/freehand/status"); if(!r.ok)throw Error("HTTP "+r.status);setStatus(await r.json()); }
    catch(e){setStatus(undefined);setMessage(humanError(e));}
  }
  useEffect(()=>{document.title="Freehand · Мастерская";void refresh();},[apiBase]);
  async function run(action:Action) {
    setBusy(action);setMessage("");setNeedsOwner(false);
    try {const r=await fetch(apiBase+"/api/system/apps/freehand/"+action,{method:"POST",headers:await ownerHeaders()});const data=await r.json();if(r.status===401||r.status===403){setNeedsOwner(true);throw Error("Нужен действующий вход владельца Мастерской. Войди как владелец, затем повтори действие.");}if(!r.ok)throw Error(data.error||"HTTP "+r.status);setMessage("Команда запуска принята. Проверь открытое окно терминала; результат сборки или авторизации появится в нём.");}
    catch(e){setMessage(humanError(e));}finally{setBusy(undefined);void refresh();}
  }
  return <main className="launcherPage emberWorkspace">
    <header className="emberWorkspaceHeader"><button type="button" className="emberBack" onClick={()=>{location.href="/";}}><ArrowLeft size={18}/> Мастерская</button>
    <div className="emberIdentity"><span className="appIcon"><Terminal/></span><div><h1>Freehand</h1><p>Microsoft · 0.1.4 · отдельный экспериментальный агент</p></div></div></header>
    <section className="appCard violet bridgeCard"><div className="cardMain bridgeMain">
      <strong>Состояние установки</strong>
      <p>{status?status.installed?status.imageReady?"Образ контейнера доступен":status.dockerReady?"Docker запущен, образ не собран":"Файлы установлены, Docker недоступен":"Файлы запуска отсутствуют":"Статус неизвестен / проверяется"}</p>
      <button type="button" onClick={()=>void refresh()} disabled={!!busy}>Обновить состояние</button>
      <button type="button" onClick={()=>void run("build")} disabled={!!busy||!status?.installed}>{busy==="build"?<LoaderCircle className="spin"/>:"Подготовить контейнер"}</button>
      <button type="button" onClick={()=>void run("login")} disabled={!!busy||!status?.imageReady}>Войти в ChatGPT (один раз)</button>
      <button type="button" onClick={()=>void run("open")} disabled={!!busy||!status?.imageReady}>Запустить Freehand</button>
      <p>Отдельные тома Docker, без подключения рабочих дисков и сокета Docker. Модель видит свои файлы сессии и имеет сетевой доступ. Авторизация и модельные вызовы не проверены; это ручной эксперимент, не исполнитель очереди SnarkRoute.</p>
      <p><a href="https://github.com/microsoft/FreeHand" target="_blank" rel="noreferrer">Документация Microsoft</a></p>
      {message?<p role="status">{message}</p>:null}
      {needsOwner?<button type="button" onClick={()=>void requestOwnerLogin().catch(e=>setMessage(humanError(e)))}>Войти как владелец Мастерской</button>:null}
    </div></section>
  </main>;
}
