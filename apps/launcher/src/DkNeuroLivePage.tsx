import { useEffect, useMemo, useRef, useState } from "react";
import { call, requestOwnerLogin } from "./AgentOpsPanel";
import "./dk-neuro-live.css";

type ModelCall={at:string;model:string;provider:string;ok:boolean;tokens:number|null};
type ToolCall={at:string;tool:string;ok:boolean};
type Attempt={n:number;executor:string;startedAt:string;endedAt:string|null;outcome:string|null;failureClass:string|null;model:string|null;provider:string|null;calls:ModelCall[];tools:ToolCall[];modelCallCount:number;toolCallCount:number};
type Task={id:string;title:string;state:string;agentId:string;executor:string|null;parentTaskId:string|null;rootTaskId:string;createdAt:string;updatedAt:string;attemptCount:number;attempts:Attempt[]};
type Snapshot={at:string;total:number;truncated:boolean;source:string;tasks:Task[]};
type Replay={task:Task;events:{at:string;type:string}[]};
const colors:Record<string,string>={running:"#56ddbe",verified:"#80aaff",failed:"#ff777e",blocked:"#ffb76b",awaiting_verification:"#d7a4ff",queued:"#9fa6bd",cancelled:"#737a8c",unknown_outcome:"#ffb76b"};
const labels:Record<string,string>={running:"В работе",verified:"Принята",failed:"Ошибка",blocked:"Заблокирована",awaiting_verification:"Приёмка",queued:"Очередь",waiting_executor:"Ждёт исполнителя",waiting_resources:"Ждёт ресурсов",waiting_window:"Ждёт окна",paused:"Пауза",cancelled:"Отмена",unknown_outcome:"Неизвестный исход"};
const fmt=(s:string)=>new Date(s).toLocaleString("ru");
function timeline(detail:Replay) {
  return [...detail.events.map(e=>({at:e.at,label:e.type,kind:"event"})),
    ...detail.task.attempts.flatMap(a=>[
      {at:a.startedAt,label:"Старт #"+a.n+" · "+a.executor,kind:"attempt"},
      ...(a.endedAt?[{at:a.endedAt,label:"Конец #"+a.n+" · "+(a.outcome??"неизвестно"),kind:"attempt"}]:[]),
      ...a.calls.map(c=>({at:c.at,label:c.provider+" / "+c.model+(c.tokens===null?" · токены неизвестны":" · "+c.tokens+" ток."),kind:"model"})),
      ...a.tools.map(c=>({at:c.at,label:c.tool+" · "+(c.ok?"OK":"ошибка"),kind:"tool"}))])].sort((a,b)=>a.at.localeCompare(b.at));
}
export function DkNeuroLivePage({apiBase}:{apiBase:string}) {
  const [data,setData]=useState<Snapshot>();const [error,setError]=useState("");const [selected,setSelected]=useState("");
  const [detail,setDetail]=useState<Replay>();const [detailError,setDetailError]=useState("");
  const [rotation,setRotation]=useState(0);const [pitch,setPitch]=useState(22);const [filter,setFilter]=useState("active");
  const [cursor,setCursor]=useState(-1);const [playing,setPlaying]=useState(false);const [refreshKey,setRefreshKey]=useState(0);
  const drag=useRef<{id:number;x:number;y:number;rot:number;pitch:number;taskId?:string;moved:boolean}>();
  const [orbiting,setOrbiting]=useState(false);
  useEffect(()=>{let alive=true;let busy=false;
    const load=async()=>{if(busy)return;busy=true;try{const result=await call<Snapshot>(apiBase,"/dk-neuro/snapshot");if(alive){setData(result);setError("");}}catch(e){if(alive)setError(String(e));}finally{busy=false;}};
    void load();const timer=setInterval(()=>void load(),5000);return()=>{alive=false;clearInterval(timer);};
  },[apiBase,refreshKey]);
  useEffect(()=>{let alive=true;setDetail(undefined);setDetailError("");setCursor(-1);setPlaying(false);
    if(selected)void call<Replay>(apiBase,"/dk-neuro/tasks/"+encodeURIComponent(selected)).then(r=>{if(alive)setDetail(r);},e=>{if(alive)setDetailError(String(e));});
    return()=>{alive=false;};
  },[apiBase,selected,refreshKey]);
  const events=useMemo(()=>detail?timeline(detail):[],[detail]);
  useEffect(()=>{if(!playing)return;const timer=setInterval(()=>setCursor(c=>{if(c>=events.length-1)return c;return c+1;}),700);return()=>clearInterval(timer);},[playing,events.length]);
  useEffect(()=>{if(cursor>=events.length-1)setPlaying(false);},[cursor,events.length]);
  const tasks=(data?.tasks??[]).filter(t=>filter==="all"||filter==="active"&&!["verified","failed","cancelled"].includes(t.state)||filter===t.state);
  const agents=[...new Set(tasks.map(t=>t.executor??t.agentId))].sort();
  const points=useMemo(()=>{
    const nodes:{id:string;label:string;kind:"agent"|"task";state:string;x:number;y:number;z:number}[]=[];
    agents.forEach((agent,i)=>{
      const a=2*Math.PI*i/Math.max(1,agents.length);nodes.push({id:"a:"+agent,label:agent,kind:"agent",state:"",x:155*Math.cos(a),y:-55,z:155*Math.sin(a)});
      const group=tasks.filter(t=>(t.executor??t.agentId)===agent);
      group.forEach((t,j)=>{const b=a+(j-(group.length-1)/2)*Math.min(.22,1.5/Math.max(1,group.length));const rad=235+Math.floor(j/9)*24;nodes.push({id:t.id,label:t.title,kind:"task",state:t.state,x:rad*Math.cos(b),y:35+(j%3)*38,z:rad*Math.sin(b)});});
    });
    return nodes;
  },[tasks,agents]);
  const projected=points.map(n=>{const a=rotation*Math.PI/180,b=pitch*Math.PI/180,x=n.x*Math.cos(a)-n.z*Math.sin(a),z=n.x*Math.sin(a)+n.z*Math.cos(a),y=n.y*Math.cos(b)-z*Math.sin(b),depth=n.y*Math.sin(b)+z*Math.cos(b),scale=650/(650+depth);return {...n,px:440+x*scale,py:265+y*scale,scale,depth};});
  const byId=new Map(projected.map(n=>[n.id,n]));
  const edges=tasks.flatMap(t=>[{a:"a:"+(t.executor??t.agentId),b:t.id,kind:"assignment"},...(t.parentTaskId&&byId.has(t.parentTaskId)?[{a:t.parentTaskId,b:t.id,kind:"parent"}]:[])]);
  const counts=Object.entries((data?.tasks??[]).reduce<Record<string,number>>((a,t)=>(a[t.state]=(a[t.state]??0)+1,a),{}));
  return <main className="dkLive"><header><div><a href="/#system">← Система</a><h1>Карта Мастерской <span>LIVE</span></h1><p>Реальные связи задач и исполнителей · журнал Мастерской</p></div></header>
    <section className="dkMeta"><strong>{error?"Нет свежих данных":data?"Связь активна":"Подключение…"}</strong><span>{data?fmt(data.at):""}</span><span>{data?.tasks.length??0} / {data?.total??0} задач{data?.truncated?" · выборка ограничена":""}</span><button onClick={()=>void requestOwnerLogin().then(()=>setRefreshKey(k=>k+1))}>Войти как владелец</button><button onClick={()=>setRefreshKey(k=>k+1)}>Обновить</button></section>
    {error&&<p role="alert" className="dkError">{error} {data?"Показан последний полученный снимок.":""}</p>}
    <section className="dkFilters"><button className={filter==="active"?"active":""} onClick={()=>setFilter("active")}>Активные</button><button className={filter==="all"?"active":""} onClick={()=>setFilter("all")}>Все</button>{counts.map(([s,n])=><button key={s} className={filter===s?"active":""} onClick={()=>setFilter(s)}><i style={{background:colors[s]??"#8e91a9"}}/>{labels[s]??s} {n}</button>)}</section>
    <div className="dkWorkspace"><section className="dkGraph"><svg viewBox="0 0 880 530" aria-label="Трёхмерная карта реальных назначений задач" className={orbiting?"orbiting":undefined} onPointerDown={e=>{
        if(e.button!==0||!e.isPrimary||drag.current)return;
        const taskId=(e.target as Element).closest("[data-task-id]")?.getAttribute("data-task-id")??undefined;
        drag.current={id:e.pointerId,x:e.clientX,y:e.clientY,rot:rotation,pitch,taskId,moved:false};
        e.currentTarget.setPointerCapture(e.pointerId);
      }} onPointerMove={e=>{
        const d=drag.current;if(!d||d.id!==e.pointerId)return;
        const dx=e.clientX-d.x,dy=e.clientY-d.y;
        if(!d.moved&&Math.hypot(dx,dy)<4)return;
        if(!d.moved){d.moved=true;setOrbiting(true);}
        setRotation(d.rot+dx*.6);setPitch(Math.max(-70,Math.min(70,d.pitch+dy*.5)));
      }} onPointerUp={e=>{
        const d=drag.current;if(!d||d.id!==e.pointerId)return;
        drag.current=undefined;setOrbiting(false);
        if(!d.moved&&Math.hypot(e.clientX-d.x,e.clientY-d.y)<4&&d.taskId)setSelected(d.taskId);
        if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);
      }} onPointerCancel={e=>{if(drag.current?.id===e.pointerId){drag.current=undefined;setOrbiting(false);}}} onLostPointerCapture={e=>{if(drag.current?.id===e.pointerId){drag.current=undefined;setOrbiting(false);}}}>
      {edges.map((e,i)=>{const a=byId.get(e.a),b=byId.get(e.b);return a&&b?<line key={i} x1={a.px} y1={a.py} x2={b.px} y2={b.py} stroke={e.kind==="parent"?"#cfa2ff":"#4d759a"} strokeOpacity={.65} strokeDasharray={e.kind==="parent"?"4 5":undefined}/>:null;})}
      {[...projected].sort((a,b)=>b.depth-a.depth).map(n=><g key={n.id} role={n.kind==="task"?"button":undefined} tabIndex={n.kind==="task"?0:undefined} data-task-id={n.kind==="task"?n.id:undefined} onKeyDown={e=>{if(n.kind==="task"&&(e.key==="Enter"||e.key===" ")){e.preventDefault();setSelected(n.id);}}}><title>{n.label}</title><circle cx={n.px} cy={n.py} r={(n.kind==="agent"?14:7)*n.scale} fill={n.kind==="agent"?"#79c8ff":colors[n.state]??"#8e91a9"} stroke={selected===n.id?"#fff":"#9aa9c5"} strokeWidth={selected===n.id?3:1}/><text x={n.px+12} y={n.py+4} fill="#dfe9ff" fontSize={n.kind==="agent"?12:10}>{n.kind==="agent"?n.label:n.label.slice(0,28)}</text></g>)}
      {!tasks.length&&<text x="440" y="260" textAnchor="middle" fill="#aebbd3">Нет задач в выбранном фильтре</text>}
    </svg><div className="dkControls"><span>ЛКМ + перетаскивание: вращение камеры · клик: выбор задачи</span><button type="button" onClick={()=>{setRotation(0);setPitch(22);}}>Сбросить вид</button><span>Сплошная: назначение · пунктир: родительская задача</span></div></section>
    <aside><h2>Задачи</h2><div className="dkTaskList">{tasks.map(t=><button key={t.id} className={selected===t.id?"active":""} onClick={()=>setSelected(t.id)}><i style={{background:colors[t.state]??"#8e91a9"}}/><span>{t.title}<small>{t.executor??t.agentId} · {labels[t.state]??t.state}</small></span></button>)}</div></aside></div>
    <section className="dkReplay"><h2>История выполнения</h2>{!selected?<p>Выбери задачу на карте или в списке.</p>:detailError?<p role="alert">{detailError}</p>:!detail?<p>Загрузка…</p>:<><h3>{detail.task.title}</h3><p>{detail.task.attemptCount} попыток · показано {detail.task.attempts.length}. Токены только из зарегистрированных model calls. Промпты и содержимое инструментов не выгружаются.</p>
      <div className="dkAttempts">{detail.task.attempts.map(a=><div key={a.n}><strong>#{a.n} {a.executor}</strong><span>{a.model??"Модель не записана"} · {a.outcome??"исход не записан"}</span><small>{a.modelCallCount} вызовов модели · {a.toolCallCount} вызовов инструментов{a.failureClass?" · "+a.failureClass:""}</small></div>)}</div>
      <div className="dkControls"><button disabled={!events.length} onClick={()=>{setCursor(-1);setPlaying(false);}}>Сначала</button><button disabled={!events.length} onClick={()=>{if(cursor>=events.length-1)setCursor(-1);setPlaying(p=>!p);}}>{playing?"Пауза":"Воспроизвести"}</button><button onClick={()=>{setCursor(events.length-1);setPlaying(false);}}>Вся история</button><input aria-label="Позиция воспроизведения" type="range" min="-1" max={Math.max(-1,events.length-1)} value={cursor} onChange={e=>{setCursor(+e.target.value);setPlaying(false);}}/><span>{cursor+1} / {events.length}</span></div>
      <div className="dkEvents">{events.slice(0,cursor+1).map((e,i)=><div key={i}><time>{fmt(e.at)}</time><b>{e.kind}</b><span>{e.label}</span></div>)}</div></>}</section>
    <footer>LIVE: события реестра, не внутренние активации LLM. Неполная телеметрия остаётся неполной. Положение узлов является визуальной раскладкой, а не измерением нейронной активности. <a href="http://127.0.0.1:5187/" target="_blank" rel="noreferrer">DK NEURO ↗</a></footer>
  </main>;
}
