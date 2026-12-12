import React, {useEffect,useState} from "react";
import {Image as ImageIcon, ArrowLeft, Download, Plus, Wand2, Trash2} from "lucide-react";
import "./image-lab.css";

type Param = {id:string; label:string; default:number; min:number; max:number; step:number};
type Operation={id:string;title:string;description:string;available:boolean;reason?:string;params:Param[]};
type Step={id:string;params:Record<string,number>};
type Snapshot={name:string;dataBase64:string;parent?:number;steps:Step[]};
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
 const source=history[active];
 useEffect(()=>{let cancelled=false;fetch(apiBase+"/api/image-lab/catalog").then(async r=>{if(!r.ok)throw new Error("Каталог недоступен: "+r.status);return r.json();}).then(body=>{if(!cancelled)setCatalog(body.operations);}).catch(e=>{if(!cancelled)setError(String(e));});return()=>{cancelled=true;};},[apiBase]);
 function importFile(file:File){if(file.size>25*1024*1024){setError("Максимум 25 МиБ.");return;}const reader=new FileReader();reader.onload=()=>{setHistory([{name:file.name,dataBase64:String(reader.result),steps:[]}]);setActive(0);setSteps([]);setError("");};reader.onerror=()=>setError("Не удалось прочитать изображение.");reader.readAsDataURL(file);}
 function add(op:Operation){setSteps(prev=>[...prev,{id:op.id,params:Object.fromEntries(op.params.map(p=>[p.id,p.default]))}]);}
 async function run(){
  if(!source||!steps.length||busy)return;
  setBusy(true);setError("");
  try{const response=await fetch(apiBase+"/api/image-lab/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({dataBase64:source.dataBase64,operations:steps})});const body=await response.json();if(!response.ok)throw new Error(body.error||"Ошибка обработки");if(typeof body.dataBase64!=="string")throw new Error("Нет результата");const index=history.length;setHistory([...history,{name:steps.map(s=>catalog.find(o=>o.id===s.id)?.title||s.id).join(" → "),dataBase64:body.dataBase64,parent:active,steps}]);setActive(index);setSteps([]);}
  catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
 }
 function download(){if(!source)return;const a=document.createElement("a");a.href=source.dataBase64;a.download=active===0?source.name:"image-lab-"+active+".png";a.click();}
 return <main className="il-page">
  <header className="il-header"><a href="/"><ArrowLeft size={18}/> Мастерская</a><h1>Лаборатория изображений</h1><label className="il-button">Импорт<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" disabled={busy} onChange={e=>{const f=e.target.files?.[0];if(f)importFile(f);}}/></label><button onClick={download} disabled={!source}><Download size={17}/> Экспорт</button></header>
  <div className="il-grid">
   <aside className="il-panel"><h2>Операции</h2>{catalog.map(op=><button key={op.id} disabled={!op.available||!source||busy||steps.length>=20} className="il-operation" title={op.reason||op.description} onClick={()=>add(op)}><strong>{op.title}</strong><small>{op.available?op.description:op.reason}</small>{op.available&&<Plus size={15}/>}</button>)}</aside>
   <section className="il-preview" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();const f=e.dataTransfer.files[0];if(f&&!busy)importFile(f);}}>{source?<img src={source.dataBase64} alt={source.name}/>:<p>Перетащи изображение сюда или нажми «Импорт».</p>}<div className="il-preview-caption">{source?.name||"Нет изображения"}</div></section>
   <aside className="il-panel"><h2>Цепочка</h2>{steps.length===0&&<small>Добавляй операции слева. Каждый запуск создаёт новый результат.</small>}{steps.map((s,i)=>{const op=catalog.find(o=>o.id===s.id);return <div className="il-step" key={i}><div><strong>{i+1}. {op?.title}</strong><button disabled={busy} onClick={()=>setSteps(prev=>prev.filter((_,j)=>j!==i))} aria-label="Удалить"><Trash2 size={14}/></button></div>{op?.params.map(p=><label key={p.id}>{p.label}<input type="number" min={p.min} max={p.max} step={p.step} value={s.params[p.id]} disabled={busy} onChange={e=>{const value=e.target.valueAsNumber; if(Number.isFinite(value))setSteps(prev=>prev.map((step,j)=>j===i?{...step,params:{...step.params,[p.id]:value}}:step));}}/></label>)}</div>;})}<button className="il-run" onClick={()=>void run()} disabled={!steps.length||!source||busy}><Wand2 size={17}/>{busy?"Обработка…":"Выполнить"}</button>{error&&<p role="alert" className="il-error">{error}</p>}
   <h2>История результатов</h2>{history.map((item,i)=><button key={i} disabled={busy} className={"il-history "+(i===active?"active":"")} onClick={()=>{setActive(i);setSteps([]);}}><img src={item.dataBase64} alt=""/><span>{i===0?"Оригинал":i+". "+item.name}{item.parent!==undefined&&<small>Вход: {item.parent}</small>}</span></button>)}</aside>
  </div>
 </main>;
}
