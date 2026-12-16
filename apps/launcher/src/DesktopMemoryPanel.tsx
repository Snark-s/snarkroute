import { useWorkshopActive } from "./workshopActivity";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { explainProcess } from "./process-explanations";
import { BridgeLaunchProfiles } from "./BridgeLaunchProfiles";

type Risk = "low" | "medium" | "high" | "protected" | "unknown";
type Profile = "light" | "maximum" | "custom";
type Preferences = { enabled: boolean; profile: Profile; selected: string[]; excluded: string[]; backgroundSelected: string[]; highSelected: string[]; labels: Record<string,Risk> };
type Proc = { pid:number; parent:number; name:string; session:number; started:string; window:boolean; ram:number; privateRam:number|null; vram:number|null };
type Item = { id:string; name:string; path:string; processes:Proc[]; ram:number; privateRam:number|null; vram:number|null; risk:Risk; reason:string; eligible:boolean; kind?:string; explicit?:boolean; backgroundCapable?:boolean };
type Snapshot = { at:string; before:number; after?:number; gpuBefore:number|null; gpuAfter?:number|null; items:{name:string;state:string}[]; results:string[] };
type Status = { preferences:Preferences; snapshot?:Snapshot; last:string[]; items:Item[]; plan:string[]; freeRam:number; totalRam:number; gpuFree:number|null };
type Release = { preferences:Preferences; saved:boolean; attempted:number; closed:number; results:string[] };
type Request = (path:string, init?:RequestInit)=>Promise<unknown>;
const risks:Record<Risk,string>={low:"Низкий риск",medium:"Средний риск",high:"Высокий риск",protected:"Защищён",unknown:"Не проверен"};
const colors:Record<Risk,string>={low:"#78c6a3",medium:"#e0be75",high:"#ff8585",protected:"#b6bdcc",unknown:"#a5aab6"};
const labels:Record<Profile,string>={light:"Лёгкий",maximum:"Максимальный безопасный",custom:"Пользовательский"};
const mib=(n:number|null|undefined)=>n==null?"—":n>=1024?(n/1024).toFixed(2)+" ГиБ":Math.round(n)+" МиБ";
const memoryColor={ram:"#69a9e6",vram:"#b098eb"};
function MemoryBar({value,max,color,label}:{value:number|null|undefined;max:number;color:string;label:string}){
  const width=value==null||max<=0?0:Math.min(100,Math.max(0,100*value/max));
  return <div title={label+": "+mib(value)+(value==null?" (нет измерения)":"; шкала "+mib(max))} style={{height:7,borderRadius:4,background:"#8e9baa20",overflow:"hidden",minWidth:85,marginTop:4}}>
    {value!=null?<div style={{width:width+"%",height:"100%",borderRadius:4,background:color}}/>:null}
  </div>;
}
const effectiveRisk=(i:Item,p:Preferences)=>!i.eligible?i.risk:i.risk==="high"&&!(["protected","unknown"].includes(p.labels[i.id]??""))?"high":p.labels[i.id]??i.risk;
const lockedRow:CSSProperties={borderTop:"1px solid #7773",background:"repeating-linear-gradient(135deg,#ffffff08 0 10px,#0000 10px 20px),#00000033"};
const lockedCell:CSSProperties={borderLeft:"3px solid #b6bdcc88"};
const canSelect=(i:Item,p:Preferences)=>i.eligible&&!(["protected","unknown"].includes(effectiveRisk(i,p)));
const hasCloseableWindow=(i:Item)=>i.processes.some(p=>p.window&&p.started);
const canCloseInBackground=(i:Item,p:Preferences)=>Boolean(i.backgroundCapable&&effectiveRisk(i,p)!=="high"&&i.processes.every(proc=>!proc.window&&proc.started));
function included(i:Item,p:Preferences){
  if(!canSelect(i,p)||p.excluded.includes(i.id))return false;
  if(effectiveRisk(i,p)==="high")return p.profile==="custom"&&p.selected.includes(i.id)&&(p.highSelected??[]).includes(i.id);
  return i.explicit&&!p.selected.includes(i.id)?false:p.profile==="custom"?p.selected.includes(i.id):p.profile==="light"?i.risk==="low":true;
}
export function memoryReleaseEstimate(plan: ReadonlyArray<Pick<Item, "privateRam" | "vram">>) {
  function sum(key: "privateRam" | "vram") {
    if (plan.some(item => item[key] == null || !Number.isFinite(item[key]))) return null;
    return plan.reduce((total, item) => total + Math.max(0, item[key] ?? 0), 0);
  }
  return { ram: sum("privateRam"), vram: sum("vram") };
}

export function DesktopMemoryPanel({ owner, request, onChanged }: { owner:boolean; request:Request; onChanged:()=>void }) {
  const active = useWorkshopActive();
  const [open,setOpen]=useState(true);
  const [status,setStatus]=useState<Status>();
  const [prefs,setPrefs]=useState<Preferences>();
  const [filter,setFilter]=useState("");
  const [riskFilter,setRiskFilter]=useState("all");
  const [sort,setSort]=useState("ram");
  const [actionInProgress,setActionInProgress]=useState<"save"|"enter"|"restore">();
  const [refreshing,setRefreshing]=useState(false);
  const [dirty,setDirty]=useState(false);
  const [message,setMessage]=useState("");
  const [refreshError,setRefreshError]=useState("");
  const [actionResults,setActionResults]=useState<string[]>();
  const ref=useRef(request);ref.current=request;
  const dirtyRef=useRef(dirty);dirtyRef.current=dirty;
  const actionRef=useRef(false);
  const refreshRef=useRef(0);
  const refreshPendingRef=useRef(false);
  async function refresh(){
    if(actionRef.current||refreshPendingRef.current)return;
    const version=++refreshRef.current;
    refreshPendingRef.current=true;setRefreshing(true);
    try {
      const data=await ref.current("/desktop-memory") as Status;
      if(version!==refreshRef.current)return;
      setStatus(data);
      if(!dirtyRef.current){setPrefs(data.preferences);setDirty(false);}
      setRefreshError("");
    }catch(e){if(version===refreshRef.current)setRefreshError(e instanceof Error?e.message:String(e));}
    finally{if(version===refreshRef.current){refreshPendingRef.current=false;setRefreshing(false);}}
  }
  useEffect(()=>{
    if(!active||!open||!owner)return;
    void refresh();
    const timer=window.setInterval(()=>{if(!document.hidden)void refresh();},15000);
    return ()=>window.clearInterval(timer);
  },[active,open,owner]);
  useEffect(()=>{
    const onHash=()=>{if(location.hash==="#desktop-memory")setOpen(true);};
    window.addEventListener("hashchange",onHash);return ()=>window.removeEventListener("hashchange",onHash);
  },[]);
  function update(p:Preferences){dirtyRef.current=true;setPrefs(p);setDirty(true);}
  async function action(kind:"save"|"enter"|"restore"){
    if(actionRef.current||!prefs)return;
    if(kind==="enter"&&!window.confirm("Закрыть выбранные приложения и перейти в режим «Компьютер свободен» после подтверждённой выгрузки? Сохрани документы и заверши загрузки и звонки."))return;
    actionRef.current=true;setActionInProgress(kind);setMessage("");setActionResults(undefined);
    ++refreshRef.current;
    refreshPendingRef.current=false;setRefreshing(false);
    try{
      if(kind==="enter"){
        const result=await ref.current("/desktop-memory/release",{method:"POST",body:JSON.stringify(prefs)}) as Release;
        if(result.saved){setPrefs(result.preferences);dirtyRef.current=false;setDirty(false);}
        setActionResults(result.results);
        if(!result.saved)setMessage("Выгрузка не запущена.");
        else if(result.closed)setMessage(`Профиль сохранён. Закрыто групп: ${result.closed} из ${result.attempted}. Компьютер свободен.`);
        else setMessage("Профиль сохранён. Приложения остались запущены.");
      }else if(kind==="restore"){
        const result=await ref.current("/desktop-memory/restore",{method:"POST"}) as {results:string[]};
        setActionResults(result.results);
        setMessage("Режим «Компьютер нужен мне» включён.");
      }else{
        const result=await ref.current("/desktop-memory",{method:"PUT",body:JSON.stringify(prefs)}) as {preferences:Preferences};
        setPrefs(result.preferences);dirtyRef.current=false;setDirty(false);
        setMessage("Настройки сохранены.");
      }
      onChanged();
    }catch(e){setMessage(e instanceof Error?e.message:String(e));}
    finally{actionRef.current=false;setActionInProgress(undefined);void refresh();}
  }
  function toggle(i:Item){
    if(!prefs||!status||!canSelect(i,prefs))return;
    const selected=new Set(prefs.profile==="custom"?prefs.selected:status.items.filter(x=>included(x,prefs)).map(x=>x.id));
    const highSelected=new Set(prefs.highSelected??[]);
    if(included(i,prefs)){selected.delete(i.id);highSelected.delete(i.id);}
    else {
      if(effectiveRisk(i,prefs)==="high"){
        if(!window.confirm("Высокий риск: "+i.name+". Разрешить штатное закрытие при переходе в свободный режим? Сначала сохрани документы и заверши вычисления. Принудительного завершения не будет."))return;
        highSelected.add(i.id);
      }
      selected.add(i.id);
    }
    update({...prefs,profile:"custom",selected:[...selected],highSelected:[...highSelected],excluded:prefs.excluded.filter(id=>id!==i.id)});
  }
  const rows=(status?.items??[]).filter(i=>!filter||[i.name,i.path,...Object.values(explainProcess(i.name,i.path,i.eligible,i.risk)),...i.processes.map(p=>String(p.pid))].some(s=>s.toLowerCase().includes(filter.toLowerCase()))).filter(i=>!prefs||riskFilter==="all"||effectiveRisk(i,prefs)===riskFilter).sort((a,b)=>sort==="vram"?(b.vram??-1)-(a.vram??-1):sort==="name"?a.name.localeCompare(b.name):(b.privateRam??b.ram)-(a.privateRam??a.ram));
  const selected=status&&prefs?status.items.filter(i=>included(i,prefs)):[];
  const plan=prefs?selected.filter(i=>hasCloseableWindow(i)||(canCloseInBackground(i,prefs)&&prefs.backgroundSelected.includes(i.id))):[];
  const estimate=memoryReleaseEstimate(plan);
  const busy=Boolean(actionInProgress);
  const all=status?.items??[];
  const ramMax=Math.max(1,...all.map(i=>i.privateRam??0));
  const vramMax=Math.max(1,...all.map(i=>i.vram??0));
  const topRam=all.filter(i=>(i.privateRam??0)>0).sort((a,b)=>(b.privateRam??0)-(a.privateRam??0)).slice(0,6);
  const topVram=all.filter(i=>(i.vram??0)>0).sort((a,b)=>(b.vram??0)-(a.vram??0)).slice(0,6);
  return <details id="desktop-memory" className="opsTask" open={open} onToggle={e=>setOpen(e.currentTarget.open)} style={{margin:"14px 0"}}>
    <summary><strong>Память компьютера · режимы RAM / VRAM</strong></summary>
    {!owner?<p>Войди в Мастерскую как владелец, чтобы увидеть процессы и настроить выгрузку.</p>:<>
      <BridgeLaunchProfiles request={request} visible={active&&open}/>
      {!prefs||!status?<><button type="button" className="secretaryButton" disabled={refreshing} onClick={()=>void refresh()}>Обновить процессы</button><p role="status">{refreshError||"Загружаю список…"}</p></>:<>
        <div style={{display:"flex",flexWrap:"wrap",gap:10,alignItems:"center"}}>
          <strong>Свободно RAM {mib(status.freeRam)} / {mib(status.totalRam)}</strong><strong>VRAM {mib(status.gpuFree)}</strong>
          <button type="button" className="secretaryButton" disabled={busy||refreshing} onClick={()=>void refresh()}>↻ Обновить</button>
          {refreshError?<small role="status">Список процессов не обновился. {refreshError}</small>:null}
        </div>
        <div style={{margin:"10px 0 14px",maxWidth:850}}>
          <div style={{display:"flex",justifyContent:"space-between",gap:8,fontSize:12}}><span>RAM занято {mib(Math.max(0,status.totalRam-status.freeRam))}</span><span>{Math.round(100*Math.max(0,status.totalRam-status.freeRam)/Math.max(1,status.totalRam))}%</span></div>
          <MemoryBar value={Math.max(0,status.totalRam-status.freeRam)} max={status.totalRam} color={memoryColor.ram} label="Занято RAM"/>
        </div>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(240px,100%),1fr))",gap:14,margin:"12px 0 18px"}}>
          {([{title:"Больше всего RAM",items:topRam,key:"privateRam",max:ramMax,color:memoryColor.ram},{title:"Больше всего VRAM",items:topVram,key:"vram",max:vramMax,color:memoryColor.vram}] as const).map(chart=><section key={chart.key} style={{border:"1px solid #7774",borderRadius:8,padding:12,minWidth:0}}>
            <strong>{chart.title}</strong>
            <small style={{display:"block",opacity:.72,marginTop:3}}>Шкала: максимум среди измеренных групп</small>
            {chart.items.length===0?<p style={{opacity:.75}}>Нет ненулевых измерений.</p>:chart.items.map(i=>{
              const info=explainProcess(i.name,i.path,i.eligible,i.risk);
              return <div key={i.id} style={{marginTop:10}}><div style={{display:"flex",justifyContent:"space-between",gap:8,fontSize:12}}><span title={i.name} style={{minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{info.title}</span><strong style={{whiteSpace:"nowrap"}}>{mib(i[chart.key])}</strong></div><MemoryBar value={i[chart.key]} max={chart.max} color={chart.color} label={chart.title}/></div>;
            })}
          </section>)}
        </div>
        <div style={{display:"flex",flexWrap:"wrap",gap:12,alignItems:"center",margin:"12px 0"}}>
          <label><input type="checkbox" disabled={busy} checked={prefs.enabled} onChange={e=>update({...prefs,enabled:e.target.checked})}/> Связать с ручным режимом «Компьютер свободен»</label>
          <label>Профиль <select disabled={busy} value={prefs.profile} onChange={e=>update({...prefs,profile:e.target.value as Profile})}>{Object.entries(labels).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select></label>
        </div>
        <section className="secretaryContext" aria-label="Прогноз освобождения памяти">
          <p><strong>Прогноз освобождения.</strong> Частная RAM {mib(estimate.ram)} · VRAM {mib(estimate.vram)}.</p>
          <p>Оценка по памяти выбранных процессов. Фактическое освобождение будет измерено после закрытия приложений.</p>
          {plan.length ? <details><summary>План закрытия · {plan.length} из {selected.length} групп</summary>
            <ul>{plan.map(item => <li key={item.id}><strong>{item.name}</strong> · {item.reason}{" "}
              <button type="button" className="secretaryButton" disabled={busy} onClick={() => toggle(item)}>Исключить</button>
            </li>)}</ul>
          </details> : <p>В текущем плане нет процессов для закрытия.</p>}
        </section>
        <div style={{display:"flex",flexWrap:"wrap",gap:8,margin:"12px 0"}}>
          <button type="button" className="secretaryButton" disabled={busy||!dirty} onClick={()=>void action("save")}>{actionInProgress==="save"?"Сохраняю…":"Сохранить профиль"}</button>
          <button type="button" className="secretaryButton primary" disabled={busy||Boolean(status.snapshot)} onClick={()=>void action("enter")}>{actionInProgress==="enter"?"Освобождаю…":"Сохранить и освободить"}</button>
          <button type="button" className="secretaryButton" disabled={busy||!status.snapshot} onClick={()=>void action("restore")}>{actionInProgress==="restore"?"Восстанавливаю…":"Вернуть приложения"}</button>
        </div>
        {message?<p role="status"><strong>{message}</strong></p>:null}
        {status.snapshot?<div className="secretaryContext"><strong>Снимок от {new Date(status.snapshot.at).toLocaleString("ru-RU")}</strong><p>RAM {mib(status.snapshot.before)} → {mib(status.snapshot.after)} · VRAM {mib(status.snapshot.gpuBefore)} → {mib(status.snapshot.gpuAfter)}. Перед следующей выгрузкой нажми «Вернуть приложения».</p></div>:null}
        <div className="secretaryContext" aria-live="polite">{(actionResults??status.snapshot?.results??status.last).map((r,i)=><div key={i}>{r}</div>)}</div>
        <div style={{display:"flex",flexWrap:"wrap",gap:8,alignItems:"center",margin:"12px 0"}}>
          <input aria-label="Поиск процесса" placeholder="Имя, назначение, путь или PID" value={filter} onChange={e=>setFilter(e.target.value)}/>
          <select aria-label="Фильтр риска" value={riskFilter} onChange={e=>setRiskFilter(e.target.value)}><option value="all">Все риски</option>{Object.entries(risks).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select>
          <select aria-label="Сортировка процессов" value={sort} onChange={e=>setSort(e.target.value)}><option value="ram">По RAM</option><option value="vram">По VRAM</option><option value="name">По имени</option></select>
          <span>{rows.length} / {status.items.length} групп</span>
          <small style={{color:colors.high}}>Красным отмечен высокий риск. Доступные редакторы можно выбрать вручную.</small>
          <small style={{opacity:.8}}>🔒 Строки в серую полоску выгрузить нельзя.</small>
        </div>
        <div style={{maxHeight:580,overflow:"auto",border:"1px solid #7774",borderRadius:8}}>
          <table style={{width:"100%",fontSize:13,borderCollapse:"collapse"}}><thead style={{position:"sticky",top:0,background:"var(--panel, #24262b)",zIndex:1}}><tr><th>Выгр.</th><th align="left">Приложение / процессы</th><th>RAM частная / WS</th><th>VRAM</th><th>Риск / метка</th></tr></thead><tbody>
            {rows.map(i=>{
              const info=explainProcess(i.name,i.path,i.eligible,i.risk);
              const risk=effectiveRisk(i,prefs), checked=included(i,prefs), selectable=canSelect(i,prefs);
              const background=canCloseInBackground(i,prefs);
              return <tr key={i.id} style={selectable?{borderTop:"1px solid #7773"}:lockedRow}>
              <td align="center" style={selectable?undefined:lockedCell}>{selectable
                ?<input type="checkbox" aria-label={"Выгрузить "+i.name} checked={checked} disabled={busy} title={risk==="high"?"Штатное закрытие с подтверждением":"Выбрать для выгрузки"} onChange={()=>toggle(i)}/>
                :<span role="img" aria-label={"Нельзя выгрузить: "+i.reason} title={"Нельзя выгрузить: "+i.reason} style={{fontSize:16,opacity:.8}}>🔒</span>}</td>
              <td style={{padding:"8px",maxWidth:480}}>
                <strong>{info.title}</strong> <small style={{opacity:.75}}>· {i.processes.length} проц.</small>
                {info.title!==i.name?<div style={{fontSize:12,marginTop:3}}>{info.purpose}</div>:null}
                <div style={{fontSize:12,marginTop:4,color:colors[risk]}}>{i.reason}</div>
                {selectable&&!hasCloseableWindow(i)?<div style={{fontSize:12,marginTop:4}}>
                  {background?<label><input type="checkbox" checked={(prefs.backgroundSelected??[]).includes(i.id)} disabled={busy||!checked} onChange={e=>{
                    const ids=new Set(prefs.backgroundSelected??[]);
                    if(e.target.checked){
                      if(!window.confirm("Разрешить принудительное завершение фонового процесса "+info.title+" без видимого окна? Убедись, что приложение сейчас не используется."))return;
                      ids.add(i.id);
                    }else ids.delete(i.id);
                    update({...prefs,backgroundSelected:[...ids]});
                  }}/> Разрешить завершение без окна</label>:i.processes.some(p=>p.window)?"Время запуска процесса не подтверждено.":"Для выгрузки открой окно приложения."}
                </div>:null}
                <details style={{marginTop:5}}><summary title={i.path}><small>{i.name} · технические сведения</small></summary><small style={{overflowWrap:"anywhere"}}>{i.path||"Путь недоступен"}</small>{i.processes.map(p=><div key={p.pid}>PID {p.pid} · родитель {p.parent} · сессия {p.session} · RAM {mib(p.privateRam)} · VRAM {mib(p.vram)} {p.window?"· окно":""}</div>)}</details>
              </td>
              <td align="right" style={{whiteSpace:"nowrap",padding:"6px 8px",minWidth:125}}><strong>{mib(i.privateRam)}</strong><small style={{display:"block",opacity:.7}}>WS {mib(i.ram)}</small><MemoryBar value={i.privateRam} max={ramMax} color={memoryColor.ram} label="Частная RAM"/></td><td align="right" style={{whiteSpace:"nowrap",padding:"6px 8px",minWidth:90}}>{mib(i.vram)}<MemoryBar value={i.vram} max={vramMax} color={memoryColor.vram} label="VRAM"/></td>
              <td style={{padding:"5px 8px"}}><span style={{color:colors[risk]}}>{risks[risk]}</span>{selectable?null:<small style={{display:"block",opacity:.75}}>нельзя выгрузить</small>}
                {i.eligible?<><br/><select aria-label={"Риск "+i.name} value={prefs.labels[i.id]??""} disabled={busy} onChange={e=>{const next={...prefs.labels};if(e.target.value)next[i.id]=e.target.value as Risk;else delete next[i.id];update({...prefs,labels:next});}}><option value="">Авто · {risks[i.risk]}</option>{Object.entries(risks).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select></>:null}</td>
            </tr>})}
          </tbody></table>
        </div>
        <p className="secretaryContext">WS включает общие страницы памяти. Частная RAM точнее оценивает возможное освобождение памяти. Прочерк в VRAM означает, что измерение недоступно.</p>
      </>}
    </>}
  </details>;
}
