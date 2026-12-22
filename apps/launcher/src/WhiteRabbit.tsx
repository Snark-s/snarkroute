import { humanError } from "./workshopResource";
import { useEffect, useState } from "react";
import { ArrowLeft, ArrowUpRight, Rabbit, LoaderCircle } from "lucide-react";
import { ownerHeaders } from "./AgentOpsPanel";

type Call = { description?: string; form_questions?: { description?: string }; id: string; title: string; status: string; deadline?: string; fee?: string; work?: string; official_url: string; form_url?: string; ai_policy?: string; eligibility?: string; requirements?: string; folder?: string; form_read?: {state:string; checked_at?:string; note?:string; error?:{message:string}}; generation?: { state: string; mode?: string; model?: string; title?: string; files?: string[]; error?: string } };
type Snapshot = { items: Call[]; errors: string[]; count: number; skipped?: number };
const labels: Record<string, string> = { new: "Новый", selected: "Выбран", draft: "Черновик", ready: "Готов", submitted: "Подан", rejected: "Отказ", accepted: "Принят", skipped: "Пропущен" };
const locked = new Set(["submitted", "accepted", "rejected", "skipped", "ready"]);
function safeLink(value?: string) { try { const u = new URL(value || ""); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password ? u.href : undefined; } catch { return undefined; } }
async function request<T>(apiBase: string, suffix = "", body?: unknown): Promise<T> {
  const response = await fetch(apiBase + "/api/agent-ops/white-rabbit" + suffix, { headers: { ...await ownerHeaders(), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Ошибка " + response.status);
  return result;
}
export function WhiteRabbitCard() {
  return <div className="appCard cyan"><button className="cardMain" onClick={() => { location.href = "/white-rabbit"; }}>
    <span className="cardGlow" /><span className="appIcon"><Rabbit /></span>
    <span className="appCopy"><strong>Белый Кролик</strong><small>Опенколлы, дедлайны и подготовка заявок</small></span>
    <span className="cardFooter"><span className="status">Открыть</span><ArrowUpRight /></span>
  </button></div>;
}
export function WhiteRabbitPage({ apiBase }: { apiBase: string }) {
  const [data, setData] = useState<Snapshot>({ count: 0, items: [], errors: [] });
  const [summaries, setSummaries] = useState<Record<string, string>>({});
  const [summarizing, setSummarizing] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function refresh() {
    setBusy(true); setError("");
    try {
      const next = await request<Snapshot>(apiBase);
      setData(next);
      setChecked(old => old.filter(id => next.items.some(i => i.id === id && !locked.has(i.status))));
      if (next.items.length) {
        setSummarizing(true);
        try {
          const result = await request<{summaries: Record<string, string>}>(apiBase, "/summaries", {});
          setSummaries(result.summaries);
        } catch { setSummaries({}); }
        finally { setSummarizing(false); }
      } else setSummaries({});
    }
    catch (e) { setError(humanError(e)); }
    finally { setBusy(false); }
  }
  useEffect(() => { void refresh(); }, [apiBase]);
  async function prepare() {
    setBusy(true); setError(""); setNotice("");
    try { const result = await request<{ folders: string[] }>(apiBase, "/prepare", { ids: checked });
      setChecked([]); setNotice("Папок с черновиками: " + result.folders.length + ". Ничего не отправлено.");
      setData(await request<Snapshot>(apiBase));
    } catch (e) { setError(humanError(e)); } finally { setBusy(false); }
  }
  async function skip(item: Call) {
    if (!confirm("Не участвуем в «" + item.title + "»? Опенколл уйдёт из ленты и не вернётся при новом импорте.")) return;
    setBusy(true); setError(""); setNotice("");
    try { await request<{ skipped: string[] }>(apiBase, "/skip", { ids: [item.id] });
      setChecked(old => old.filter(id => id !== item.id));
      setData(old => ({ ...old, items: old.items.filter(i => i.id !== item.id), count: Math.max(0, old.count - 1), skipped: (old.skipped || 0) + 1 }));
      setNotice("«" + item.title + "» — не участвуем, убран из ленты.");
    } catch (e) { setError(humanError(e)); } finally { setBusy(false); }
  }
  async function inspectForm(id: string) {
    setBusy(true); setError(""); setNotice("");
    try {
      const r = await request<{form:{state:string; note?:string; error?:{message:string}}}>(apiBase, "/inspect-form", {id});
      setNotice("Чтение формы: " + ({read:"поля получены",partial:"частично",unavailable:"не удалось"} as Record<string,string>)[r.form.state] + (r.form.note ? " · " + r.form.note : "") + (r.form.error?.message ? " · " + r.form.error.message : ""));
      setData(await request<Snapshot>(apiBase));
    } catch(e) {setError(humanError(e));} finally {setBusy(false);}
  }
  return <main className="launcherPage">
    <header className="workshopHeader"><div className="workshopMasthead"><button onClick={() => { location.href = "/"; }}><ArrowLeft /> Мастерская</button><h1><Rabbit /> Белый Кролик</h1></div>
      <p>Новые возможности из Telegram, FilmFreeway и международных источников. Выбери интересные, чтобы собрать черновики.</p>
      <p>Найдено: {data.count} · Выбрано: {checked.length}{data.skipped ? " · Не участвуем: " + data.skipped : ""}</p>
      <div style={{ display:"flex",gap:12,flexWrap:"wrap" }}><button disabled={busy} onClick={() => void refresh()}>Обновить</button>
      <button disabled={busy || !checked.length} onClick={() => void prepare()}>Подготовить выбранные ({checked.length})</button>{busy && <LoaderCircle className="spin" />}</div>
    </header>
    {error && <div className="errorBanner" role="alert">{error}</div>}
    {notice && <p role="status">{notice}</p>}
    {data.errors.map(e => <p key={e} className="errorBanner">{e}</p>)}
    {!busy && !error && !data.items.length && <p>Пока нет импортированных находок. После отчётов радаров они появятся здесь.</p>}
    <section style={{display:"grid",gap:12,marginTop:16}}>
      {[...data.items].sort((a,b)=>(a.deadline || "9999").localeCompare(b.deadline || "9999")).map(item => <article key={item.id} className="appCard" style={{padding:18}}>
        <label style={{display:"flex",alignItems:"center",gap:12}}><input type="checkbox" disabled={busy || locked.has(item.status)} checked={checked.includes(item.id)} onChange={e=>setChecked(old=>e.target.checked?[...new Set([...old,item.id])]:old.filter(id=>id!==item.id))} /><strong>{item.title}</strong></label>
        <p><strong>О конкурсе</strong> · {summaries[item.id] || (summarizing ? "Готовлю краткий пересказ…" : "Пересказ пока недоступен. Проверь официальные условия.")}</p>
        <p>{labels[item.status] || item.status} · Дедлайн: {item.deadline || "не проверен"} · Взнос: {item.fee || "не проверен"}</p>
        <p>Работа: {item.work || "не выбрана"}</p>
        <details><summary>Требования</summary><p>ИИ: {item.ai_policy || "не проверено"}</p><p>География: {item.eligibility || "не проверено"}</p><p>{typeof item.requirements === "string" ? item.requirements : JSON.stringify(item.requirements || "")}</p></details>
        {safeLink(item.official_url) && <a href={safeLink(item.official_url)} target="_blank" rel="noopener noreferrer">Официальные условия</a>}
        {safeLink(item.form_url) && <> · <a href={safeLink(item.form_url)} target="_blank" rel="noopener noreferrer">Форма</a></>}
        {item.form_url && <p><button disabled={busy} onClick={() => void inspectForm(item.id)}>Прочитать форму</button> {item.form_read ? (({read:"поля прочитаны",partial:"прочитана частично",unavailable:"форма недоступна"} as Record<string,string>)[item.form_read.state] || item.form_read.state) : "не прочитана"}</p>}
        {item.generation && <p>ChatGPT: {({generated:"материалы созданы",ineligible:"условия не подходят",failed:"ошибка",unknown:"исход не подтверждён",running:"проверить выполнение",deferred:"подготовка отложена"} as Record<string,string>)[item.generation.state] || item.generation.state}{item.generation.title ? " · " + item.generation.title : ""}{item.generation.error ? " · " + item.generation.error : ""}</p>}
        {item.folder && <p style={{overflowWrap:"anywhere"}}>Папка: {item.folder}</p>}
        {!["submitted","accepted","rejected"].includes(item.status) && <p><button disabled={busy} onClick={() => void skip(item)}>Не участвуем</button></p>}
      </article>)}
    </section>
    <p>Черновик не означает готовность к отправке. ChatGPT готовит новые индивидуальные материалы в DOCX. SnarkBrowser читает вопросы; заполнение и отправка формы пока не подключены.</p>
  </main>;
}
