import { useEffect, useRef, useState } from "react";
import { explainProcess } from "./process-explanations";

type Risk = "low" | "medium" | "high" | "protected" | "unknown";
type Profile = "light" | "maximum" | "custom";
type Preferences = { enabled: boolean; profile: Profile; selected: string[]; excluded: string[]; backgroundSelected: string[]; highSelected: string[]; labels: Record<string,Risk> };
type Proc = { pid:number; parent:number; name:string; session:number; window:boolean; ram:number; privateRam:number|null; vram:number|null };
type Item = { id:string; name:string; path:string; processes:Proc[]; ram:number; privateRam:number|null; vram:number|null; risk:Risk; reason:string; eligible:boolean; kind?:string; explicit?:boolean; backgroundCapable?:boolean };
type Snapshot = { at:string; before:number; after?:number; gpuBefore:number|null; gpuAfter?:number|null; items:{name:string;state:string}[]; results:string[] };
type Status = { preferences:Preferences; snapshot?:Snapshot; last:string[]; items:Item[]; plan:string[]; freeRam:number; totalRam:number; gpuFree:number|null };
type Request = (path:string, init?:RequestInit)=>Promise<unknown>;
const risks:Record<Risk,string>={low:"Низкий",medium:"Средний",high:"Высокий",protected:"Защищён",unknown:"Неизвестен"};
const colors:Record<Risk,string>={low:"#78c6a3",medium:"#e0be75",high:"#ff8585",protected:"#ff8585",unknown:"#a5aab6"};
const labels:Record<Profile,string>={light:"Лёгкий",maximum:"Максимальный безопасный",custom:"Пользовательский"};
const mib=(n:number|null|undefined)=>n==null?"—":n>=1024?(n/1024).toFixed(2)+" ГиБ":Math.round(n)+" МиБ";
const memoryColor={ram:"#69a9e6",vram:"#b098eb"};
function MemoryBar({value,max,color,label}:{value:number|null|undefined;max:number;color:string;label:string}){
  const width=value==null||max<=0?0:Math.min(100,Math.max(0,100*value/max));
  return <div title={label+": "+mib(value)+(value==null?" (нет измерения)":"; шкала "+mib(max))} style={{height:7,borderRadius:4,background:"#8e9baa20",overflow:"hidden",minWidth:85,marginTop:4}}>
    {value!=null?<div style={{width:width+"%",height:"100%",borderRadius:4,background:color}}/>:null}
  </div>;
}
const effectiveRisk=(i:Item,p:Preferences)=>i.risk==="protected"?"protected":i.risk==="high"&&!(["protected","unknown"].includes(p.labels[i.id]??""))?"high":p.labels[i.id]??i.risk;
const canSelect=(i:Item,p:Preferences)=>i.eligible&&!(["protected","unknown"].includes(effectiveRisk(i,p)));
function included(i:Item,p:Preferences){
  if(!canSelect(i,p)||p.excluded.includes(i.id))return false;
  if(effectiveRisk(i,p)==="high")return p.profile==="custom"&&p.selected.includes(i.id)&&(p.highSelected??[]).includes(i.id);
  return i.explicit&&!p.selected.includes(i.id)?false:p.profile==="custom"?p.selected.includes(i.id):p.profile==="light"?i.risk==="low":true;
}
export function DesktopMemoryPanel({ owner, request, onChanged }: { owner:boolean; request:Request; onChanged:()=>void }) {
  const [open,setOpen]=useState(location.hash==="#desktop-memory");
  const [status,setStatus]=useState<Status>();
  const [prefs,setPrefs]=useState<Preferences>();
  const [filter,setFilter]=useState("");
  const [riskFilter,setRiskFilter]=useState("all");
  const [sort,setSort]=useState("ram");
  const [busy,setBusy]=useState(false);
  const [dirty,setDirty]=useState(false);
  const [message,setMessage]=useState("");
  const ref=useRef(request);ref.current=request;
  const dirtyRef=useRef(dirty);dirtyRef.current=dirty;
  const busyRef=useRef(false);
  async function refresh(reset=false){
    if(busyRef.current)return;
    busyRef.current=true;setBusy(true);
    try {
      const data=await ref.current("/desktop-memory") as Status;
      setStatus(data);
      if(reset||!dirtyRef.current){setPrefs(data.preferences);setDirty(false);}
      setMessage("");
    }catch(e){setMessage(String(e));}
    finally{busyRef.current=false;setBusy(false);}
  }
  useEffect(()=>{
    if(!open||!owner)return;
    void refresh();
    const timer=window.setInterval(()=>{if(!document.hidden)void refresh();},15000);
    return ()=>window.clearInterval(timer);
  },[open,owner]);
  useEffect(()=>{
    const onHash=()=>{if(location.hash==="#desktop-memory")setOpen(true);};
    window.addEventListener("hashchange",onHash);return ()=>window.removeEventListener("hashchange",onHash);
  },[]);
  function update(p:Preferences){dirtyRef.current=true;setPrefs(p);setDirty(true);}
  async function action(kind:"save"|"enter"|"restore"){
    if(busyRef.current||!prefs)return;
    if(kind==="enter"&&!window.confirm("Перейти в режим «Компьютер свободен» и закрыть выбранные приложения? Проверь, что важные изменения сохранены, загрузки и звонки завершены. Для отдельно отмеченных фоновых приложений разрешено завершение без окна."))return;
    busyRef.current=true;setBusy(true);setMessage("");
    try{
      if(kind!=="restore"){
        const value=kind==="enter"?{...prefs,enabled:true}:prefs;
        await ref.current("/desktop-memory",{method:"PUT",body:JSON.stringify(value)});
        setPrefs(value);dirtyRef.current=false;setDirty(false);
      }
      if(kind==="enter")await ref.current("/mode",{method:"PUT",body:JSON.stringify({mode:"free"})});
      if(kind==="restore")await ref.current("/desktop-memory/restore",{method:"POST"});
      onChanged();
      setMessage(kind==="save"?"Настройки сохранены.":"Режим переключён.");
    }catch(e){setMessage(String(e));}
    finally{busyRef.current=false;setBusy(false);void refresh();}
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
  const plan=status&&prefs?status.items.filter(i=>included(i,prefs)):[];
  const all=status?.items??[];
  const ramMax=Math.max(1,...all.map(i=>i.privateRam??0));
  const vramMax=Math.max(1,...all.map(i=>i.vram??0));
  const topRam=all.filter(i=>(i.privateRam??0)>0).sort((a,b)=>(b.privateRam??0)-(a.privateRam??0)).slice(0,6);
  const topVram=all.filter(i=>(i.vram??0)>0).sort((a,b)=>(b.vram??0)-(a.vram??0)).slice(0,6);
  return <details id="desktop-memory" className="opsTask" open={open} onToggle={e=>setOpen(e.currentTarget.open)} style={{margin:"14px 0"}}>
    <summary><strong>Память компьютера · режимы RAM / VRAM</strong></summary>
    {!owner?<p>Войди в Мастерскую как владелец, чтобы увидеть процессы и настроить выгрузку.</p>:<>
      <p className="secretaryContext">При ручном переходе в свободный режим можно закрыть разрешённые приложения, а при возвращении восстановить их. Неизвестные процессы отображаются автоматически, но не закрываются без проверенного способа выхода и запуска. Режим по расписанию сам приложения не закрывает.</p>
      {!prefs||!status?<><button type="button" className="secretaryButton" disabled={busy} onClick={()=>void refresh()}>Обновить процессы</button><p>{message||"Загружаю список…"}</p></>:<>
        <div style={{display:"flex",flexWrap:"wrap",gap:10,alignItems:"center"}}>
          <strong>Свободно RAM {mib(status.freeRam)} / {mib(status.totalRam)}</strong><strong>VRAM {mib(status.gpuFree)}</strong>
          <button type="button" className="secretaryButton" disabled={busy} onClick={()=>void refresh()}>↻ Обновить</button>
        </div>
        <div style={{margin:"10px 0 14px",maxWidth:850}}>
          <div style={{display:"flex",justifyContent:"space-between",gap:8,fontSize:12}}><span>RAM занято {mib(Math.max(0,status.totalRam-status.freeRam))}</span><span>{Math.round(100*Math.max(0,status.totalRam-status.freeRam)/Math.max(1,status.totalRam))}%</span></div>
          <MemoryBar value={Math.max(0,status.totalRam-status.freeRam)} max={status.totalRam} color={memoryColor.ram} label="Занято RAM"/>
        </div>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(240px,1fr))",gap:14,margin:"12px 0 18px"}}>
          {([{title:"Больше всего RAM",items:topRam,key:"privateRam",max:ramMax,color:memoryColor.ram},{title:"Больше всего VRAM",items:topVram,key:"vram",max:vramMax,color:memoryColor.vram}] as const).map(chart=><section key={chart.key} style={{border:"1px solid #7774",borderRadius:8,padding:12,minWidth:0}}>
            <strong>{chart.title}</strong>
            <small style={{display:"block",opacity:.72,marginTop:3}}>Шкала: максимум среди измеренных групп</small>
            {chart.items.length===0?<p style={{opacity:.75}}>Нет ненулевых измерений.</p>:chart.items.map(i=>{
              const info=explainProcess(i.name,i.path,i.eligible,i.risk),keep=["protected","high"].includes(effectiveRisk(i,prefs));
              return <div key={i.id} style={{marginTop:10}}><div style={{display:"flex",justifyContent:"space-between",gap:8,fontSize:12}}><span title={i.name} style={{minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",color:keep?colors.protected:undefined}}>{info.title}</span><strong style={{whiteSpace:"nowrap"}}>{mib(i[chart.key])}</strong></div><MemoryBar value={i[chart.key]} max={chart.max} color={chart.color} label={chart.title}/></div>;
            })}
          </section>)}
        </div>
        <div style={{display:"flex",flexWrap:"wrap",gap:12,alignItems:"center",margin:"12px 0"}}>
          <label><input type="checkbox" checked={prefs.enabled} onChange={e=>update({...prefs,enabled:e.target.checked})}/> Связать с ручным режимом «Компьютер свободен»</label>
          <label>Профиль <select value={prefs.profile} onChange={e=>update({...prefs,profile:e.target.value as Profile})}>{Object.entries(labels).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select></label>
        </div>
        <p>План: <strong>{plan.length} приложений</strong>, {mib(plan.reduce((s,i)=>s+(i.privateRam??0),0))} частной RAM (не гарантия освобождения), {mib(plan.some(i=>i.vram==null)?null:plan.reduce((s,i)=>s+(i.vram??0),0))} VRAM. Максимальный профиль закрывает только известные разрешённые приложения. Браузер Яндекса, мессенджеры и торренты требуют явного выбора. Chrome, модели, драйверы, синхронизация и инфраструктура защищены. Проверенные редакторы с высоким риском можно выбрать вручную в пользовательском профиле.</p>
        <div style={{display:"flex",flexWrap:"wrap",gap:8,margin:"12px 0"}}>
          <button type="button" className="secretaryButton" disabled={busy||!dirty} onClick={()=>void action("save")}>Сохранить профиль</button>
          <button type="button" className="secretaryButton primary" disabled={busy||Boolean(status.snapshot)} onClick={()=>void action("enter")}>Сохранить и освободить</button>
          <button type="button" className="secretaryButton" disabled={busy||!status.snapshot} onClick={()=>void action("restore")}>Вернуть приложения</button>
        </div>
        {status.snapshot?<div className="secretaryContext"><strong>Снимок от {new Date(status.snapshot.at).toLocaleString("ru-RU")}</strong><p>RAM: {mib(status.snapshot.before)} → {mib(status.snapshot.after)}. VRAM: {mib(status.snapshot.gpuBefore)} → {mib(status.snapshot.gpuAfter)}.</p>{status.snapshot.results.map((r,i)=><div key={i}>{r}</div>)}</div>:status.last.length?<div className="secretaryContext">{status.last.map((r,i)=><div key={i}>{r}</div>)}</div>:null}
        <div style={{display:"flex",flexWrap:"wrap",gap:8,alignItems:"center",margin:"12px 0"}}>
          <input aria-label="Поиск процесса" placeholder="Имя, назначение, путь или PID" value={filter} onChange={e=>setFilter(e.target.value)}/>
          <select aria-label="Фильтр риска" value={riskFilter} onChange={e=>setRiskFilter(e.target.value)}><option value="all">Все риски</option>{Object.entries(risks).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select>
          <select aria-label="Сортировка процессов" value={sort} onChange={e=>setSort(e.target.value)}><option value="ram">По RAM</option><option value="vram">По VRAM</option><option value="name">По имени</option></select>
          <span>{rows.length} / {status.items.length} групп</span>
          <small style={{color:colors.protected}}>Красный: высокий риск или системная защита</small>
        </div>
        <div style={{maxHeight:580,overflow:"auto",border:"1px solid #7774",borderRadius:8}}>
          <table style={{width:"100%",fontSize:13,borderCollapse:"collapse"}}><thead style={{position:"sticky",top:0,background:"var(--panel, #24262b)",zIndex:1}}><tr><th>Выгр.</th><th align="left">Приложение / процессы</th><th>RAM частная / WS</th><th>VRAM</th><th>Риск / метка</th></tr></thead><tbody>
            {rows.map(i=>{const info=explainProcess(i.name,i.path,i.eligible,i.risk);const keep=["protected","high"].includes(effectiveRisk(i,prefs));return <tr key={i.id} style={{borderTop:"1px solid #7773",background:keep?"rgba(190,48,48,.09)":undefined}}>
              <td align="center"><input type="checkbox" aria-label={"Выгрузить "+i.name} checked={included(i,prefs)} disabled={!canSelect(i,prefs)} title={canSelect(i,prefs)?effectiveRisk(i,prefs)==="high"?"Штатное закрытие с подтверждением":"Выбрать для выгрузки":"Системная защита или непроверенный способ восстановления"} onChange={()=>toggle(i)}/></td>
              <td style={{padding:"8px",maxWidth:480}}><strong style={{color:keep?colors.protected:undefined}}>{info.title}</strong> <small style={{opacity:.75}}>· {i.processes.length} проц.</small><div style={{fontSize:12,marginTop:3}}>{info.purpose}</div><div style={{fontSize:12,marginTop:4,color:colors[effectiveRisk(i,prefs)]}}>{info.advice}</div><details style={{marginTop:5}}><summary title={i.path}><small>{i.name} · технические сведения</small></summary><small style={{overflowWrap:"anywhere"}}>{i.path||"Путь недоступен"}</small><p>{i.reason}</p>{i.backgroundCapable?<label style={{display:"block",margin:"6px 0",color:"#e0be75"}}><input type="checkbox" checked={(prefs.backgroundSelected??[]).includes(i.id)} disabled={!included(i,prefs)} onChange={e=>{const ids=new Set(prefs.backgroundSelected??[]);if(e.target.checked){if(!window.confirm("Разрешить завершение фонового процесса "+info.title+" без видимого окна? Убедись, что нет активной работы. Это принудительное завершение, не обычный выход."))return;ids.add(i.id);}else ids.delete(i.id);update({...prefs,backgroundSelected:[...ids]});}}/> Разрешить завершение без окна</label>:null}{i.processes.map(p=><div key={p.pid}>PID {p.pid} · родитель {p.parent} · сессия {p.session} · RAM {mib(p.privateRam)} · VRAM {mib(p.vram)} {p.window?"· окно":""}</div>)}</details></td>
              <td align="right" style={{whiteSpace:"nowrap",padding:"6px 8px",minWidth:125}}><strong>{mib(i.privateRam)}</strong><small style={{display:"block",opacity:.7}}>WS {mib(i.ram)}</small><MemoryBar value={i.privateRam} max={ramMax} color={memoryColor.ram} label="Частная RAM"/></td><td align="right" style={{whiteSpace:"nowrap",padding:"6px 8px",minWidth:90}}>{mib(i.vram)}<MemoryBar value={i.vram} max={vramMax} color={memoryColor.vram} label="VRAM"/></td>
              <td style={{padding:"5px 8px"}}><span style={{color:colors[effectiveRisk(i,prefs)]}}>{effectiveRisk(i,prefs)==="protected"?"Заблокирован":effectiveRisk(i,prefs)==="high"?"Осторожно: высокий риск":risks[effectiveRisk(i,prefs)]}</span>{keep?<><br/><small>{risks[effectiveRisk(i,prefs)]}</small></>:null}<br/><select aria-label={"Риск "+i.name} value={prefs.labels[i.id]??""} disabled={i.risk==="protected"} onChange={e=>{const next={...prefs.labels};if(e.target.value)next[i.id]=e.target.value as Risk;else delete next[i.id];update({...prefs,labels:next});}}><option value="">Авто: {risks[i.risk]}</option>{Object.entries(risks).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select></td>
            </tr>})}
          </tbody></table>
        </div>
        <p className="secretaryContext">Полосы RAM и VRAM сравниваются по отдельным шкалам; полная полоса соответствует максимальному измеренному потребителю в своей категории, а не всему объёму памяти. WS включает общие страницы памяти; частная RAM точнее для оценки выгрузки. VRAM может быть неизвестна. Назначение известных процессов справочное: имя само по себе не подтверждает подлинность файла. Метка риска не снимает системную защиту. Приложения, которые не завершились штатно, остаются запущенными. Для отдельных проверенных программ можно явно разрешить завершение без окна (в технических сведениях).</p>
      </>}
      {message?<p role="status">{message}</p>:null}
    </>}
  </details>;
}
