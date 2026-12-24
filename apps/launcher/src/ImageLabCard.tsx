import { humanError } from "./workshopResource";
import React, {useEffect,useState} from "react";
import {Image as ImageIcon, ArrowLeft, Download, Plus, Wand2, Trash2} from "lucide-react";
import "./image-lab.css";
import {ownerHeaders,requestOwnerLogin} from "./AgentOpsPanel";

type Param = {id:string; label:string; type?:string; default:number|string; min:number; max:number; step:number};
type Operation={id:string;title:string;description:string;available:boolean;reason?:string;params:Param[]};
type Step={id:string;params:Record<string,number|string>};
type Attachment={name:string;dataBase64:string};
type Snapshot={name:string;dataBase64:string;parent?:number;steps:Step[];node?:string;attachments?:Attachment[]};
export function ImageLabCard(){
 return <article className="appCard" onClick={()=>location.href="/image-lab"}><button type="button" className="cardMain" style={{width:"100%",textAlign:"left"}}><span className="appIcon"><ImageIcon/></span><span className="appCopy"><strong>Лаборатория изображений</strong><small>Обработка, цепочки, карты и слои</small></span></button></article>;
}
export function ImageLabPage({apiBase}:{apiBase:string}){
 const [catalog,setCatalog]=useState<Operation[]>([]);
 const [history,setHistory]=useState<Snapshot[]>([]);
 const [active,setActive]=useState(0);
 const [steps,setSteps]=useState<Step[]>([]);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState("");
 const [placement,setPlacement]=useState<"local"|"auto"|"cloud">("local");
 const [consent,setConsent]=useState(false);
 const [profile,setProfile]=useState<"preview_360"|"preview_720">("preview_720");
 const [pending,setPending]=useState<{taskId:string;parent:number;steps:Step[];name:string;video?:boolean;node?:string}|null>(null);
 const [notice,setNotice]=useState("");
 const source=history[active];
 const isVideo=source?.dataBase64.startsWith("data:video/mp4;")===true;
 useEffect(()=>{let cancelled=false;fetch(apiBase+"/api/image-lab/catalog").then(async r=>{if(!r.ok)throw new Error("Каталог недоступен: "+r.status);return r.json();}).then(body=>{if(!cancelled)setCatalog(body.operations);}).catch(e=>{if(!cancelled)setError(humanError(e));});return()=>{cancelled=true;};},[apiBase]);
 function importFile(file:File){const video=file.type==="video/mp4"||/\.mp4$/i.test(file.name);const limit=video?64:25;if(file.size>limit*1024*1024){setError("Максимум "+limit+" МиБ.");return;}const reader=new FileReader();reader.onload=()=>{const value=String(reader.result);setHistory([{name:file.name,dataBase64:video?"data:video/mp4;base64,"+value.split(",")[1]:value,steps:[]}]);setActive(0);setSteps([]);setConsent(false);setError("");setNotice("");};reader.onerror=()=>setError("Не удалось прочитать изображение.");reader.readAsDataURL(file);}
 function add(op:Operation){setSteps(prev=>[...prev,{id:op.id,params:Object.fromEntries(op.params.map(p=>[p.id,p.default]))}]);}
 async function checkCloud(job:NonNullable<typeof pending>){
  const headers=await ownerHeaders();
  const response=await fetch(apiBase+(job.video?"/api/image-lab/video/":"/api/image-lab/cloud/")+encodeURIComponent(job.taskId),{headers,signal:AbortSignal.timeout(10000)});
  const body=await response.json();if(!response.ok)throw Error(body.error||"Ошибка проверки задачи");
  setNotice((body.node==="local"?"Локальный CPU":"SnarkCompute")+" · "+body.state+" · "+(body.reason||job.taskId));
  if(body.state==="verified"&&typeof body.dataBase64==="string"){
   const index=history.length;setHistory([...history,{name:job.name,dataBase64:body.dataBase64,parent:job.parent,steps:job.steps,node:body.node==="local"?"Локально":"Облако"}]);setActive(index);setSteps([]);setPending(null);setConsent(false);
   return true;
  }else if(["failed","cancelled","blocked","unknown_outcome"].includes(body.state)){setError(body.reason||"Облачная задача не завершена");return true;}
  return false;
 }
 async function run(){
  if(!source||(!isVideo&&!steps.length)||busy||pending||placement!=="local"&&!consent)return;
  setBusy(true);setError("");setNotice("");
  const name=isVideo?"H.264 · "+(profile==="preview_720"?"720p":"360p")+" · 24 fps":steps.map(s=>catalog.find(o=>o.id===s.id)?.title||s.id).join(" → ");
  try{
   const cloud=placement!=="local";
   const paid=!isVideo&&steps.some(s=>s.id==="banana");
   if(paid&&!window.confirm("Nano Banana — платный вызов (около $0.07 за кадр 1K, крупнее дороже). Запустить?"))return;
   const headers=cloud||isVideo||paid?await ownerHeaders():{};
   const response=await fetch(apiBase+(isVideo?"/api/image-lab/video/dispatch":cloud?"/api/image-lab/dispatch":"/api/image-lab/run"),{method:"POST",headers:{"Content-Type":"application/json",...headers},body:JSON.stringify(isVideo?{dataBase64:source.dataBase64,profile,placement,allowCloudTransfer:consent}:{dataBase64:source.dataBase64,operations:steps,...(cloud?{placement,allowCloudTransfer:consent}:{})})});
   const body=await response.json();if(!response.ok)throw Error(body.error||"Ошибка обработки");
   setConsent(false);
   if(body.taskId){const job={taskId:body.taskId,parent:active,steps:[...steps],name,video:isVideo,node:body.node};setPending(job);setNotice("Задача "+body.taskId+" · "+body.placementReason);return;}
   if(typeof body.dataBase64!=="string")throw Error("Нет результата");
   const index=history.length;setHistory([...history,{name,dataBase64:body.dataBase64,parent:active,steps,node:paid?"Model Gateway":"Локально",attachments:body.attachments}]);setActive(index);setSteps([]);setNotice(body.placementReason||"Локальное выполнение");
  }catch(e){setError(humanError(e));}finally{setBusy(false);}
 }
 useEffect(()=>{if(!pending)return;let live=true;let timer:ReturnType<typeof setTimeout>;const poll=async()=>{if(!live)return;setBusy(true);try{const done=await checkCloud(pending);if(live&&!done)timer=setTimeout(poll,2500);}catch(e){if(live)setError(humanError(e));}finally{if(live)setBusy(false);}};timer=setTimeout(poll,2500);return()=>{live=false;clearTimeout(timer);};},[pending]);
 function download(){if(!source)return;const a=document.createElement("a");a.href=source.dataBase64;a.download=active===0?source.name:"media-lab-"+active+(isVideo?".mp4":".png");a.click();}
 return <main className="il-page">
  <header className="il-header"><a href="/"><ArrowLeft size={18}/> Мастерская</a><h1>Лаборатория изображений</h1><label className="il-button">Импорт<input type="file" accept="image/png,image/jpeg,image/webp,image/gif,video/mp4" disabled={busy||!!pending} onChange={e=>{const f=e.target.files?.[0];if(f)importFile(f);}}/></label><button onClick={download} disabled={!source}><Download size={17}/> Экспорт</button></header>
  <div className="il-grid">
   <aside className="il-panel"><h2>Операции</h2>{catalog.map(op=><button key={op.id} disabled={isVideo||!op.available||!source||busy||!!pending||steps.length>=(placement==="local"?20:8)} className="il-operation" title={op.reason||op.description} onClick={()=>add(op)}><strong>{op.title}</strong><small>{op.available?op.description:op.reason}</small>{op.available&&<Plus size={15}/>}</button>)}</aside>
   <section className="il-preview" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();const f=e.dataTransfer.files[0];if(f&&!busy&&!pending)importFile(f);}}>{source?isVideo?<video src={source.dataBase64} controls style={{maxWidth:"100%",maxHeight:"100%"}}/>:<img src={source.dataBase64} alt={source.name}/>:<p>Перетащи изображение или короткий MP4 сюда либо нажми «Импорт».</p>}<div className="il-preview-caption">{source?.name||"Нет изображения"}</div></section>
   <aside className="il-panel"><h2>{isVideo?"Видеопрокси":"Цепочка"}</h2>{isVideo&&<><label>Профиль<select value={profile} disabled={busy||!!pending} onChange={e=>setProfile(e.target.value as typeof profile)}><option value="preview_360">360p · 24 fps</option><option value="preview_720">720p · 24 fps</option></select></label><small>MP4 до 64 МиБ, до 20 секунд. H.264, без звука, с сохранением пропорций кадра.</small></>}{!isVideo&&steps.length===0&&<small>Добавляй операции слева. Каждый запуск создаёт новый результат.</small>}{steps.map((s,i)=>{const op=catalog.find(o=>o.id===s.id);return <div className="il-step" key={i}><div><strong>{i+1}. {op?.title}</strong><button disabled={busy} onClick={()=>setSteps(prev=>prev.filter((_,j)=>j!==i))} aria-label="Удалить"><Trash2 size={14}/></button></div>{op?.params.map(p=><label key={p.id}>{p.label}{p.type==="text"?<textarea rows={3} maxLength={p.max} value={s.params[p.id]} disabled={busy} onChange={e=>{const value=e.target.value;setSteps(prev=>prev.map((step,j)=>j===i?{...step,params:{...step.params,[p.id]:value}}:step));}}/>:<input type="number" min={p.min} max={p.max} step={p.step} value={s.params[p.id]} disabled={busy} onChange={e=>{const value=e.target.valueAsNumber; if(Number.isFinite(value))setSteps(prev=>prev.map((step,j)=>j===i?{...step,params:{...step.params,[p.id]:value}}:step));}}/>}</label>)}</div>;})}<label>Вычислительный узел<select value={placement} disabled={busy||!!pending} onChange={e=>{setPlacement(e.target.value as typeof placement);setConsent(false);}}><option value="local">Этот компьютер</option><option value="auto">Авто · разгрузить компьютер</option><option value="cloud">Облако · SnarkCompute</option></select></label>{placement!=="local"&&<><label><input type="checkbox" checked={consent} disabled={busy||!!pending} onChange={e=>setConsent(e.target.checked)}/> Разрешаю отправить только выбранный файл в ModelScope для этого запуска.</label><button disabled={busy||!!pending} onClick={()=>void requestOwnerLogin().catch(e=>setError(humanError(e)))}>Вход владельца</button></>}{(isVideo||steps.some(s=>s.id==="banana"))&&placement==="local"&&<button disabled={busy||!!pending} onClick={()=>void requestOwnerLogin().catch(e=>setError(humanError(e)))}>Вход владельца</button>}<button className="il-run" onClick={()=>void run()} disabled={(!isVideo&&!steps.length)||!source||busy||!!pending||placement!=="local"&&(!consent||steps.length>8)}><Wand2 size={17}/>{busy?"Обработка…":"Выполнить"}</button>{notice&&<small>{notice}</small>}{pending&&<><button disabled={busy} onClick={()=>{setBusy(true);void checkCloud(pending).catch(e=>setError(humanError(e))).finally(()=>setBusy(false));}}>Проверить задачу</button><button disabled={busy} onClick={()=>{setPending(null);setConsent(false);setNotice("Задача остаётся в общей очереди; новая отправка не выполнена.");}}>Отсоединить просмотр</button></>}{error&&<p role="alert" className="il-error">{error}</p>}
   {source?.attachments?.map(a=><a key={a.name} className="il-button" href={a.dataBase64} download={a.name}><Download size={15}/> Скачать {a.name}</a>)}<h2>История результатов</h2>{history.map((item,i)=><button key={i} disabled={busy||!!pending} className={"il-history "+(i===active?"active":"")} onClick={()=>{setActive(i);setSteps([]);setConsent(false);}}>{item.dataBase64.startsWith("data:video/mp4;")?<video src={item.dataBase64} muted preload="metadata" style={{width:48,height:32,objectFit:"contain"}}/>:<img src={item.dataBase64} alt=""/>}<span>{i===0?"Оригинал":i+". "+item.name}{item.node&&<small>{item.node}</small>}{item.parent!==undefined&&<small>Вход: {item.parent}</small>}</span></button>)}</aside>
  </div>
 </main>;
}
