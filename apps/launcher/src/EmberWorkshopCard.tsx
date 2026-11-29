import { useState } from "react";
import { ownerHeaders } from "./AgentOpsPanel";
import "./EmberWorkshopCard.css";

type NodeStatus = {
  node: { active:boolean; ready:boolean };
  client:{ installed:boolean;diagnostic:string };
  observation:string|null; snapshotAt:string;
};
const CONFIRM_PUBLIC="I UNDERSTAND EMBER REQUESTS MAY BE PUBLIC";
const SETUP:Record<string,string>={
  init:"CREATE SEPARATE CONSUMER KEY",
  faucet:"CLAIM TESTNET FAUCET ONCE",
  fund:"TRANSFER 0.001 TESTNET SPARK",
};
export function EmberWorkshopCard({apiBase}:{apiBase:string}) {
  const [mode,setMode]=useState<"node"|"chat"|"setup">("node");
  const [status,setStatus]=useState<NodeStatus|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [prompt,setPrompt]=useState("");
  const [response,setResponse]=useState("");
  const [strong,setStrong]=useState(false);
  const [maxTokens,setMaxTokens]=useState(128);
  const [accept,setAccept]=useState(false);
  async function call(route:string,body?:unknown) {
    const headers={...await ownerHeaders(), ...(body?{"content-type":"application/json"}:{})};
    const res=await fetch(`${apiBase}/api/workshop/ember/${route}`, {
      method:body?"POST":"GET", headers, ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(body?130000:90000),
    });
    const data=await res.json();
    if(!res.ok)throw new Error(data.error||data.errorText||"Запрос Ember завершился с ошибкой");
    return data;
  }
  async function refresh(){
    setBusy(true);setError("");setNotice("");
    try{setStatus(await call("status") as NodeStatus);}catch(e){setError(String(e));}finally{setBusy(false);}
  }
  async function chat(){
    if(!accept||!prompt.trim()||busy)return;
    setBusy(true);setError("");setNotice("");setResponse("");
    try{
      const r=await call("chat",{prompt,maxTokens,strong,confirm:CONFIRM_PUBLIC});
      setResponse(String(r.text||"Ответа нет"));
    }catch(e){setError(String(e)+"; исход операции может быть неопределённым, не повторяй запрос вслепую");}
    finally{setBusy(false);}
  }
  async function setup(action:"init"|"faucet"|"fund"){
    if(busy||!window.confirm("Выполнить одноразовое действие с отдельным тестовым счётом Ember? Настоящие деньги и залог ноды не используются."))return;
    setBusy(true);setError("");setNotice("");
    try{const r=await call(action,{confirm:SETUP[action]});setNotice(String(r.text||"Операция завершена"));}
    catch(e){setError(String(e)+"; при неизвестном исходе НЕ повторяй действие без проверки");}
    finally{setBusy(false);}
  }
  return <article className="emberCard" aria-label="Ember: инструмент Мастерской">
    <header className="emberCardHeader">
      <div><strong>Ember</strong><small>Децентрализованный ИИ · отдельный инструмент Мастерской</small></div>
      <span className="emberTestBadge">TESTNET</span>
    </header>
    <nav className="emberNav" aria-label="Разделы Ember">
      <button type="button" aria-pressed={mode==="node"} onClick={()=>setMode("node")}>Нода</button>
      <button type="button" aria-pressed={mode==="chat"} onClick={()=>setMode("chat")}>Чат</button>
      <button type="button" aria-pressed={mode==="setup"} onClick={()=>setMode("setup")}>Подключение</button>
    </nav>
    {mode==="node"&&<div className="emberPanel">
      <p>Проверка запускает WSL при необходимости. Показатели берутся с твоей настоящей ноды.</p>
      <button type="button" disabled={busy} onClick={()=>void refresh()}>{busy?"Проверяю…":"Проверить ноду"}</button>
      {status&&<div className="emberStats">
        <span>Служба: <b>{status.node.active?"работает":"не работает"}</b></span>
        <span>Сеть: <b>{status.node.ready?"READY":"не готова"}</b></span>
        <span>Клиент: <b>{status.client.installed?"установлен":"нет подключения"}</b></span>
        <small>Проверено: {new Date(status.snapshotAt).toLocaleString("ru-RU")}</small>
        <details><summary>Отчёт наблюдателя</summary><pre>{status.observation||"Отчёт недоступен"}</pre></details>
        <details><summary>Диагностика клиента</summary><pre>{status.client.diagnostic}</pre></details>
      </div>}
    </div>}
    {mode==="chat"&&<div className="emberPanel">
      <p>Запрос уходит в открытую экспериментальную сеть. Участники могут видеть его содержимое. Не отправляй личные файлы, секреты и заказные материалы.</p>
      <select aria-label="Модель Ember" disabled={busy} value={strong?"strong":"basic"} onChange={e=>setStrong(e.target.value==="strong")}>
        <option value="basic">Qwen2.5 1.5B</option><option value="strong">Qwen3.6 35B MoE (если доступна)</option>
      </select>
      <textarea aria-label="Текст запроса к Ember" rows={5} maxLength={3000} disabled={busy} value={prompt} placeholder="Придумай необычный сюжет для короткого фантастического фильма…" onChange={e=>setPrompt(e.target.value)}/>
      <label className="emberInline">Максимум токенов <input type="number" min={1} max={512} value={maxTokens} disabled={busy} onChange={e=>setMaxTokens(Number(e.target.value))}/></label>
      <label className="emberAccept"><input type="checkbox" checked={accept} onChange={e=>setAccept(e.target.checked)}/> Понимаю, что запрос могут видеть сторонние узлы.</label>
      <button type="button" onClick={()=>void chat()} disabled={busy||!accept||!prompt.trim()}>Отправить тестовый запрос</button>
      {response&&<pre className="emberOutput">{response}</pre>}
    </div>}
    {mode==="setup"&&<div className="emberPanel">
      <p>Отдельный потребительский ключ внутри Ubuntu, без доступа к ключу и залогу твоей ноды. Все Spark тестовые и не являются деньгами.</p>
      <button type="button" disabled={busy} onClick={()=>void setup("init")}>1. Создать отдельный ключ</button>
      <button type="button" disabled={busy} onClick={()=>void setup("faucet")}>2. Получить тестовые Spark</button>
      <button type="button" disabled={busy} onClick={()=>void setup("fund")}>3. Пополнить тестовый баланс запросов: 0,001 Spark</button>
      <small>После неизвестного результата ничего не повторяется автоматически.</small>
    </div>}
    {error&&<p role="alert" className="emberError">{error}</p>}
    {notice&&<pre role="status" className="emberOutput">{notice}</pre>}
  </article>;
}
