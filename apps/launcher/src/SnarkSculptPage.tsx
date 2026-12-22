import { humanError } from "./workshopResource";
import React,{useEffect,useState} from "react";
import { ownerHeaders } from "./AgentOpsPanel";
type State={installed:boolean;busy:boolean;workspace:string;version:string};
type Result={job:string;revision:string;report:Record<string,unknown>;previews:Record<string,string>};
const views=["front","right","back","left"] as const;
function toBase64(file:File){return new Promise<string>((resolve,reject)=>{if(file.size>140000||file.type!=="image/png"){reject(Error("Нужен PNG до 140 КБ"));return;}const reader=new FileReader();reader.onerror=()=>reject(Error("Не удалось прочитать PNG"));reader.onload=()=>resolve(String(reader.result).split(",")[1]);reader.readAsDataURL(file);});}
export function SnarkSculptPage({apiBase}:{apiBase:string}){
 const [state,setState]=useState<State>();const [mode,setMode]=useState("fit_smoke");const [job,setJob]=useState("");const [busy,setBusy]=useState(false);const [result,setResult]=useState<Result>();const [error,setError]=useState("");
 const [masks,setMasks]=useState<Record<string,string>>({});const [span,setSpan]=useState(3.4);const [iterations,setIterations]=useState(5);const [center,setCenter]=useState("0,0,0");const [source,setSource]=useState(false);
 const [strokes,setStrokes]=useState('[{"kind":"inflate","center":[0,-0.9,0.3],"radius":0.55,"strength":0.4,"symmetry":true}]');
 const path=apiBase+"/api/workshop/snarksculpt";
 async function refresh(){try{const r=await fetch(path+"/status");if(!r.ok)throw Error("Статус недоступен");setState(await r.json());}catch(e){setError(humanError(e));}}
 useEffect(()=>{document.title="SnarkSculpt";void refresh();},[]);
 async function post(route:string,data:unknown){const r=await fetch(path+route,{method:"POST",headers:{...(await ownerHeaders()),"Content-Type":"application/json"},body:JSON.stringify(data)});const body=await r.json();if(!r.ok)throw Error(body.error??"Ошибка Blender");return body;}
 async function run(){setBusy(true);setError("");try{
  const sourceField=source&&result?{source:{job:result.job,revision:result.revision}}:{};
  let runMode=mode,runJob=job;
  if(mode==="new_fit"){runMode="fit";runJob=(await post("/prepare",{mode:"fit",input:{center:center.split(",").map(x=>Number(x.trim())),span,iterations,masks,...sourceField}})).job;}
  if(mode==="new_plan"){runMode="plan";runJob=(await post("/prepare",{mode:"plan",input:{strokes:JSON.parse(strokes),...sourceField}})).job;}
  setResult(await post("/run",{mode:runMode,job:runJob}));
 }catch(e){setError(humanError(e));}finally{setBusy(false);void refresh();}}
 async function download(file:string){if(!result)return;try{const r=await fetch(path+"/artifact/"+encodeURIComponent(result.job)+"/"+encodeURIComponent(result.revision)+"/"+file,{headers:await ownerHeaders()});if(!r.ok)throw Error("Файл недоступен");const url=URL.createObjectURL(await r.blob());const a=document.createElement("a");a.href=url;a.download=file;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e){setError(humanError(e));}}
 const ready=mode.endsWith("_smoke")||mode==="new_plan"||(mode==="new_fit"&&Object.keys(masks).length>0)||((mode==="fit"||mode==="plan")&&/^[A-Za-z0-9_-]{1,64}$/.test(job));
 return <main className="launcherPage workshopHome"><header className="workshopHeader"><a href="/">← Мастерская</a><h1>SnarkSculpt 0.2</h1><p>Blender · CPU · геометрическая коррекция по силуэтам</p></header>
 <section className="appCard" style={{padding:24,display:"grid",gap:12}}><p>{state?.installed?"Движок установлен":"Движок не обнаружен"}</p><p>{state?.workspace}</p><p>Согласованные ортографические маски 128×128. Не нейросетевой анализ фотографий.</p>
 <label>Операция <select value={mode} disabled={busy} onChange={e=>setMode(e.target.value)}><option value="fit_smoke">Тест итеративной коррекции</option><option value="brush_smoke">Тест кистей</option><option value="new_fit">Новая коррекция по маскам</option><option value="new_plan">Новый проход кистями</option><option value="fit">Готовая папка: маски</option><option value="plan">Готовая папка: JSON-план</option></select></label>
 {(mode==="fit"||mode==="plan")&&<label>Имя подготовленной папки задачи <input value={job} disabled={busy} onChange={e=>setJob(e.target.value)} placeholder="my-sculpt"/></label>}
 {(mode==="new_fit"||mode==="new_plan")&&result&&<label><input type="checkbox" checked={source} disabled={busy} onChange={e=>setSource(e.target.checked)}/> Продолжить с предыдущей модели (копия)</label>}
 {mode==="new_fit"&&<><div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(190px,1fr))",gap:12}}>{views.map(v=><label key={v}>{v} {masks[v]?"✓":""}<input type="file" accept="image/png" disabled={busy} onChange={e=>{const f=e.target.files?.[0];if(f)void toBase64(f).then(data=>setMasks(m=>({...m,[v]:data}))).catch(err=>setError(humanError(err)));else setMasks(m=>{const n={...m};delete n[v];return n;});}}/></label>)}</div><label>Центр кадра X,Y,Z <input value={center} onChange={e=>setCenter(e.target.value)} disabled={busy}/></label><label>Размер кадра <input type="number" min=".001" step=".1" value={span} onChange={e=>setSpan(Number(e.target.value))} disabled={busy}/></label><label>Итерации <input type="number" min="1" max="12" value={iterations} onChange={e=>setIterations(Number(e.target.value))} disabled={busy}/></label></>}
 {mode==="new_plan"&&<label>Мазки JSON<textarea rows={6} style={{width:"100%"}} value={strokes} disabled={busy} onChange={e=>setStrokes(e.target.value)}/></label>}
 <button disabled={busy||!state?.installed||!ready} onClick={()=>void run()}>{busy?"Blender работает…":"Запустить"}</button>
 {error&&<p role="alert">{error}</p>}</section>
 {result&&<section style={{padding:24}}><h2>{result.job} / {result.revision}</h2><div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(140px,1fr))",gap:12}}>{Object.entries(result.previews).map(([name,data])=><figure key={name}><img style={{width:"100%",maxWidth:256}} src={"data:image/png;base64,"+data} alt={name}/><figcaption>{name}</figcaption></figure>)}</div><div>{["after.blend","model.glb","model.stl","report.json"].map(file=><button key={file} onClick={()=>void download(file)}>{file}</button>)}</div><pre style={{whiteSpace:"pre-wrap"}}>{JSON.stringify(result.report,null,2)}</pre></section>}</main>;
}
