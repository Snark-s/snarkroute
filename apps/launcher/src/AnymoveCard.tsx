import { useEffect, useState } from "react";
import { PersonStanding, LoaderCircle, ArrowUpRight, ArrowLeft } from "lucide-react";
import { ownerHeaders } from "./AgentOpsPanel";

type Example = { id: string };
type Creature = { id: string; meshPresent: boolean; prepped: boolean; rigged: boolean; rigInfo: boolean; readerTrained: boolean; referenceReady?: boolean; datasetReady?: boolean; results?: string[]; examples: Example[] };
type Status = { installed: boolean; pythonDepsReady: boolean; busy: boolean; workspace: string; creatures: Creature[]; video: { available: boolean; reason: string }; readerTraining: { available: boolean; reason: string }; capture: { available: boolean; reason: string } };
type SolveResult = { job: string; creature: string; example?: string; captureJob?: string; frames: number; bones: number; sync: Record<string, unknown> | null };
type ApplyResult = { job: string; creature: string; glb: string; frames: number | null };

async function getStatus(apiBase: string): Promise<Status | undefined> {
  const r = await fetch(apiBase + "/api/system/apps/anymove/status");
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}

export function AnymoveCard({ apiBase }: { apiBase: string }) {
  const [installed, setInstalled] = useState<boolean>();
  useEffect(() => { let active = true; getStatus(apiBase).then(s => { if (active) setInstalled(s?.installed); }).catch(() => { if (active) setInstalled(false); }); return () => { active = false; }; }, [apiBase]);
  return <div className="appCard violet">
    <button type="button" className="cardMain" onClick={() => { location.href = "/anymove"; }} aria-label="Открыть AnyMove">
      <span className="cardGlow" />
      <span className="appIcon"><PersonStanding /></span>
      <span className="appCopy"><strong>AnyMove</strong><small>Анимация 3D-персонажей · CPU</small></span>
      <span className="cardFooter"><span className="status">{installed === undefined ? "Проверка…" : installed ? "Открыть" : "Не установлен"}</span><ArrowUpRight /></span>
    </button>
  </div>;
}

export function AnymovePage({ apiBase }: { apiBase: string }) {
  const [status, setStatus] = useState<Status>();
  const [creature, setCreature] = useState("");
  const [example, setExample] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [solved, setSolved] = useState<SolveResult>();
  const [applied, setApplied] = useState<ApplyResult>();
  const [video, setVideo] = useState("Y:/Приложения/AnyMove/runs/dragon/videos/roar/s1/h3max.mp4");
  const [captured, setCaptured] = useState<{ job: string; overlay: string; confidence: number }>();
  const path = apiBase + "/api/system/apps/anymove";
  async function refresh() { try { const s = await getStatus(apiBase); setStatus(s); if (s && !creature && s.creatures.length) setCreature(s.creatures[0].id); } catch (e) { setError(String(e)); } }
  useEffect(() => { document.title = "AnyMove · Мастерская"; void refresh(); }, []);
  const current = status?.creatures.find(c => c.id === creature);
  useEffect(() => { setExample(current?.examples[0]?.id ?? ""); setSolved(undefined); setApplied(undefined); }, [creature]);
  async function post(route: string, data: unknown) {
    const r = await fetch(path + route, { method: "POST", headers: { ...(await ownerHeaders()), "Content-Type": "application/json" }, body: JSON.stringify(data) });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error ?? "Ошибка");
    return body;
  }
  async function solve() { setBusy(true); setError(""); try { setApplied(undefined); setSolved(await post("/solve", captured ? { creature, captureJob: captured.job } : { creature, example })); } catch (e) { setError(String(e)); } finally { setBusy(false); void refresh(); } }
  async function apply() { if (!solved) return; setBusy(true); setError(""); try { setApplied(await post("/apply", { creature: solved.creature, job: solved.job })); } catch (e) { setError(String(e)); } finally { setBusy(false); void refresh(); } }
  async function buildRig() { setBusy(true); setError(""); try { await post("/build-rig", { creature }); await refresh(); } catch (e) { setError(String(e)); } finally { setBusy(false); } }
  async function reference() { setBusy(true); setError(""); try { await post("/reference", { creature }); await refresh(); } catch (e) { setError(String(e)); } finally { setBusy(false); } }
  async function train() { setBusy(true); setError(""); try { await post("/train", { creature, samples: 64, epochs: 2, batch: 4 }); await refresh(); } catch (e) { setError(String(e)); } finally { setBusy(false); } }
  async function capture() { setBusy(true); setError(""); try { setCaptured(await post("/capture", { creature, video })); } catch (e) { setError(String(e)); } finally { setBusy(false); void refresh(); } }
  async function download() { if (!applied) return; try { const r = await fetch(path + "/artifact/" + encodeURIComponent(applied.job) + "/animation.glb", { headers: await ownerHeaders() }); if (!r.ok) throw new Error("Файл недоступен"); const url = URL.createObjectURL(await r.blob()); const a = document.createElement("a"); a.href = url; a.download = "animation.glb"; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); } catch (e) { setError(String(e)); } }
  return <main className="launcherPage emberWorkspace">
    <header className="emberWorkspaceHeader">
      <button type="button" className="emberBack" onClick={() => { location.href = "/"; }}><ArrowLeft size={18} /> Мастерская</button>
      <div className="emberIdentity"><span className="appIcon"><PersonStanding /></span><div><h1>AnyMove</h1><p>Локальная анимация 3D-персонажей: Blender + CPU-подгонка рига</p></div></div>
    </header>
    <div className="emberPageBody">
      <section className="appCard violet bridgeCard"><div className="cardMain bridgeMain">
        <span className="bridgeHead"><span className="appIcon"><PersonStanding /></span><span className={"bridgeBadge " + (status?.installed ? "running" : "checking")}>{status === undefined ? "Проверка…" : status.installed ? (status.pythonDepsReady ? "Установлен" : "Python-зависимости не готовы") : "Не установлен"}</span></span>
        <small>{status?.workspace}</small>
        <label>Существо <select value={creature} disabled={busy} onChange={e => setCreature(e.target.value)}>{status?.creatures.map(c => <option key={c.id} value={c.id}>{c.id}{c.rigged ? " · риг готов" : c.meshPresent ? " · есть мэш" : " · нет мэша"}</option>)}</select></label>
        {current && <small>риг: {current.rigged ? "готов" : "нет"} · reader: {current.readerTrained ? "обучен" : "нет"} · примеры клипов: {current.examples.length}</small>}
        <div className="buttonRow"><button type="button" disabled={busy || !current?.meshPresent || current.rigged} onClick={() => void buildRig()}>Импортировать GLB + rig.json</button><button type="button" disabled={busy || !current?.rigged} onClick={() => void reference()}>Подготовить reference</button></div>
        <button type="button" disabled={busy || !current?.rigged} onClick={() => void train()}>Dataset + train (GPU lease)</button>
        <label>Двухракурсное видео <input value={video} disabled={busy} onChange={e => setVideo(e.target.value)} /></label>
        <button type="button" disabled={busy || !current?.readerTrained || !video} onClick={() => void capture()}>Capture: detect + overlay</button>
        {captured && <small>capture {captured.job} · confidence {captured.confidence.toFixed(3)} · overlay готов</small>}
        <label>Пример клипа (det.npz) <select value={example} disabled={busy || !current?.examples.length} onChange={e => setExample(e.target.value)}>{current?.examples.map(ex => <option key={ex.id} value={ex.id}>{ex.id}</option>)}</select></label>
        <button type="button" disabled={busy || !status?.pythonDepsReady || !current?.rigInfo || (!example && !captured)} onClick={() => void solve()}>{busy ? <LoaderCircle className="spin" /> : "Подогнать риг под клип (CPU)"}</button>
        {solved && <small>job {solved.job} · {solved.frames} кадров · {solved.bones} костей</small>}
        <button type="button" disabled={busy || !solved || !current?.rigged} onClick={() => void apply()}>{busy ? <LoaderCircle className="spin" /> : "Экспортировать GLB"}</button>
        {!current?.rigged && solved && <small>Для экспорта нужен готовый rigged.blend (anymove_build_rig); у этого существа его пока нет.</small>}
        {applied && <button type="button" onClick={() => void download()}>Скачать animation.glb</button>}
        {error && <p className="bridgeNotice">{error}</p>}
        <small>Видеогенерация вызывается только через существующий Model Gateway после проверки каталога провайдера; прямой fal и платный тест не используются.</small>
      </div></section>
    </div>
  </main>;
}
