import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, Download, LoaderCircle, Paperclip, RefreshCw, Send, Sparkles, Trash2 } from "lucide-react";
import { OwnerLoginRequired, ownerHeaders, requestOwnerLogin } from "./AgentOpsPanel";
import {
  geminiAttachmentError,
  geminiBudgetLine,
  geminiConfirmLabel,
  geminiEstimateLabel,
  geminiFreeModels,
  geminiModelLabel,
  geminiPriceLabel,
  geminiRateLabel,
  geminiRunnableModels,
  geminiSubmitBlock,
  GEMINI_MAX_ATTACHMENTS,
  GEMINI_PAID_CONFIRM,
  type GeminiPanelEstimate,
  type GeminiPanelModel,
  type GeminiPanelStatus
} from "./gemini-panel";
import "./gemini-panel.css";

type Modality = { id: string; title: string; status: "supported" | "unsupported"; note: string };
type StatusResponse = GeminiPanelStatus & {
  modalities: Modality[];
  googleOne: string;
  snapshotAt: string;
  channels: GeminiPanelStatus["channels"] & { paid: { keyEnv: string }; free: { keyEnv: string } };
};
type Attachment = { name: string; dataUri: string };
type ChatTurn = { role: "owner" | "gemini"; text: string; model?: string; cost?: string; image?: { dataBase64: string; filename: string; savedAs: string } };

export function GeminiWorkshopTile() {
  return <div className="appCard">
    <button type="button" className="cardMain" onClick={() => { location.href = "/gemini"; }} aria-label="Открыть Gemini">
      <span className="appIcon branded"><img src="/gemini-icon.svg" alt="" /></span>
      <span className="appCopy">
        <strong>Gemini</strong>
        <small>Живой список моделей, чат с вложениями и изображения</small>
      </span>
      <span className="cardFooter"><span className="status">Открыть</span><ArrowUpRight /></span>
    </button>
  </div>;
}

export function GeminiWorkshopPage({ apiBase }: { apiBase: string }) {
  const [mode, setMode] = useState<"chat" | "image" | "catalog">("chat");
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [models, setModels] = useState<GeminiPanelModel[]>([]);
  const [listingNote, setListingNote] = useState("");
  const [channel, setChannel] = useState<"paid" | "free">("paid");
  const [textModel, setTextModel] = useState("");
  const [imageModel, setImageModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [maxTokens, setMaxTokens] = useState(4096);
  const [aspectRatio, setAspectRatio] = useState("1:1");
  const [imageSize, setImageSize] = useState("1K");
  const [freeModel, setFreeModel] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loginNeeded, setLoginNeeded] = useState(false);
  const [estimate, setEstimate] = useState<GeminiPanelEstimate | null>(null);
  const [estimatePending, setEstimatePending] = useState(false);
  const loading = useRef<Promise<void> | null>(null);
  const estimateRequest = useRef(0);

  useEffect(() => {
    document.title = "Gemini · Мастерская";
    const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (favicon) { favicon.href = "/gemini-icon.svg"; favicon.type = "image/svg+xml"; }
  }, []);

  const call = useCallback(async (route: string, body?: unknown) => {
    const headers = { ...await ownerHeaders(), ...(body ? { "content-type": "application/json" } : {}) };
    const response = await fetch(`${apiBase}/api/workshop/gemini/${route}`, {
      method: body ? "POST" : "GET",
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(body ? 310_000 : 40_000)
    });
    if (response.status === 401 || response.status === 403) throw new OwnerLoginRequired();
    if (response.status === 404) throw new Error("Маршруты панели Gemini ещё не загружены работающим сервером. Нажми «Перезапустить SnarkRoute» и обнови страницу.");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Gemini: HTTP ${response.status}`);
    return data;
  }, [apiBase]);

  const refresh = useCallback(async (withModels: boolean) => {
    if (loading.current) return loading.current;
    setError("");
    const request = (async () => {
      try {
        const state = await call("status") as StatusResponse;
        setStatus(state);
        setLoginNeeded(false);
        if (!state.channels.free.selectable) setChannel("paid");
        if (withModels && state.channels.paid.configured) {
          const list = await call("models") as { models: GeminiPanelModel[]; listingNote: string };
          setModels(list.models ?? []);
          setListingNote(list.listingNote ?? "");
          setTextModel(previous => previous || geminiRunnableModels(list.models ?? [], "text")[0]?.id || "");
          setImageModel(previous => previous || geminiRunnableModels(list.models ?? [], "image")[0]?.id || "");
        }
      } catch (e) {
        if (e instanceof OwnerLoginRequired) { setLoginNeeded(true); setError("Войди как владелец Мастерской."); }
        else setError(String(e instanceof Error ? e.message : e));
      }
    })();
    loading.current = request;
    try { await request; } finally { if (loading.current === request) loading.current = null; }
  }, [call]);

  useEffect(() => { void refresh(true); }, [refresh]);

  function addFiles(files: FileList | null) {
    if (!files?.length) return;
    setError("");
    for (const file of Array.from(files).slice(0, GEMINI_MAX_ATTACHMENTS)) {
      const problem = geminiAttachmentError(file);
      if (problem) { setError(problem); continue; }
      const reader = new FileReader();
      reader.onload = () => setAttachments(previous => previous.length >= GEMINI_MAX_ATTACHMENTS ? previous : [...previous, { name: file.name, dataUri: String(reader.result) }]);
      reader.onerror = () => setError(`Не удалось прочитать ${file.name}.`);
      reader.readAsDataURL(file);
    }
  }

  const free = channel === "free" && mode !== "image";
  const runnable = free ? geminiFreeModels(status ?? undefined) : geminiRunnableModels(models, mode === "image" ? "image" : "text");
  const selected = free ? runnable.find(model => model.id === freeModel) ?? runnable[0] : runnable.find(model => model.id === (mode === "image" ? imageModel : textModel));
  const sizes = mode === "image" && selected?.price.rate?.kind === "image" ? Object.keys(selected.price.rate.sizes ?? { "1K": 0 }) : [];
  const size = sizes.includes(imageSize) ? imageSize : sizes[0] ?? "1K";
  const selectedId = selected?.id ?? "";
  const attachmentKey = attachments.map(item => item.dataUri.length).join(",");

  /** Price of exactly this request, asked of the server before anything can be spent. Nothing is generated here. */
  useEffect(() => {
    if (mode === "catalog" || channel !== "paid" || !selectedId || !prompt.trim() || busy) {
      setEstimate(null); setEstimatePending(false);
      return;
    }
    const ticket = ++estimateRequest.current;
    setEstimatePending(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const result = await call(mode === "image" ? "image/estimate" : "chat/estimate", {
            channel, model: selectedId, prompt,
            ...(attachments.length ? { attachments: attachments.map(item => item.dataUri) } : {}),
            ...(mode === "image" ? { aspectRatio, imageSize: size } : { maxTokens })
          }) as { estimatedUsd: number | null; price: { currency: string }; allowed: boolean; reason?: string };
          if (ticket !== estimateRequest.current) return;
          setEstimate({
            estimatedUsd: result.estimatedUsd,
            currency: result.price?.currency ?? "USD",
            allowed: result.allowed,
            ...(result.reason ? { reason: result.reason } : {})
          });
        } catch (e) {
          if (ticket !== estimateRequest.current) return;
          setEstimate(null);
          setNotice(`Оценка стоимости не получена: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          if (ticket === estimateRequest.current) setEstimatePending(false);
        }
      })();
    }, 400);
    return () => { clearTimeout(timer); };
  }, [call, mode, channel, selectedId, prompt, maxTokens, aspectRatio, size, attachmentKey, attachments, busy]);

  /** A changed estimate invalidates the owner's confirmation: the checkbox always refers to the shown number. */
  useEffect(() => { setConfirmed(false); }, [estimate?.estimatedUsd]);

  const block = geminiSubmitBlock({
    channel, prompt, model: selected, confirmed, busy, status: status ?? undefined,
    attachments: attachments.length,
    requiresAttachment: false,
    image: mode === "image",
    estimate,
    estimatePending
  });

  async function run() {
    if (block) { setNotice(block); return; }
    setBusy(true); setError(""); setNotice("");
    const question = prompt;
    try {
      const payload = {
        channel, model: selected!.id, prompt: question,
        ...(attachments.length ? { attachments: attachments.map(item => item.dataUri) } : {}),
        ...(channel === "paid" ? { confirm: GEMINI_PAID_CONFIRM } : {}),
        ...(mode === "image" ? { aspectRatio, imageSize: size } : { maxTokens })
      };
      const result = await call(mode === "image" ? "image" : "chat", payload) as {
        text?: string; image?: { dataBase64: string; filename: string; savedAs: string };
        actualUsd: number | null; estimatedUsd: number; model: string; budget: GeminiPanelStatus["budget"];
      };
      setTurns(previous => [...previous, { role: "owner", text: question + (attachments.length ? ` · вложений: ${attachments.length}` : "") }, {
        role: "gemini",
        text: result.text || (result.image ? "Изображение готово." : "Пустой ответ."),
        model: result.model,
        cost: result.estimatedUsd === 0 ? "бесплатно" : `оценка ${result.estimatedUsd.toFixed(4)} $${result.actualUsd !== null ? ` · факт ${result.actualUsd.toFixed(6)} $` : ""}`,
        ...(result.image ? { image: result.image } : {})
      }]);
      setPrompt(""); setAttachments([]); setConfirmed(false);
      if (status) setStatus({ ...status, budget: result.budget });
      void refresh(false);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally { setBusy(false); }
  }

  return <main className="launcherPage geminiPage">
    <header className="geminiHeader">
      <button type="button" className="geminiBack" onClick={() => { location.href = "/"; }}><ArrowLeft size={18} /> Мастерская</button>
      <div className="geminiIdentity">
        <img src="/gemini-icon.svg" alt="" />
        <div>
          <span className="geminiEyebrow"><Sparkles size={14} /> GOOGLE AI API · БЕЗ AI STUDIO</span>
          <h1>Gemini</h1>
          <p>Чат, анализ вложений, изображения и честный живой список моделей.</p>
        </div>
      </div>
      <button type="button" className="geminiRefresh" disabled={busy} onClick={() => void refresh(true)}>
        <RefreshCw size={16} /> Обновить
      </button>
    </header>

    <section className="geminiChannels">
      <div className={"geminiChannel" + (channel === "paid" ? " active" : "")}>
        <label><input type="radio" name="gemini-channel" checked={channel === "paid"} onChange={() => { setChannel("paid"); setConfirmed(false); }} />
          <strong>Платный канал</strong></label>
        <small>{status?.channels.paid.status ?? "состояние неизвестно"} · {status?.channels.paid.keyEnv}</small>
        <small>{status?.channels.paid.note}</small>
        <small>{geminiBudgetLine(status ?? undefined)}</small>
      </div>
      <div className={"geminiChannel" + (channel === "free" ? " active" : "")}>
        <label><input type="radio" name="gemini-channel" disabled={!status?.channels.free.selectable}
          checked={channel === "free"} onChange={() => { setChannel("free"); setConfirmed(false); }} />
          <strong>Бесплатный канал (Helium, Hydrogen)</strong></label>
        <small>{status?.channels.free.status ?? "состояние неизвестно"}</small>
        <small>{status?.channels.free.note}</small>
        <small>Отдельный ключ проекта без billing: {status?.channels.free.keyEnv}</small>
      </div>
    </section>
    {status && <p className="geminiHint">{status.googleOne}</p>}

    <div className="geminiTabs" role="tablist" aria-label="Режим Gemini">
      {([["chat", "Чат и вложения"], ["image", "Изображения"], ["catalog", "Живой список моделей"]] as const).map(([id, label]) =>
        <button key={id} type="button" role="tab" aria-selected={mode === id} onClick={() => { setMode(id); setNotice(""); setConfirmed(false); }}>{label}</button>)}
    </div>

    {mode !== "catalog" && <section className="geminiPanel">
      <label className="geminiField">Модель
        <select value={selectedId} disabled={busy || !runnable.length}
          onChange={event => { setConfirmed(false); if (mode === "image") setImageModel(event.target.value); else if (free) setFreeModel(event.target.value); else setTextModel(event.target.value); }}>
          {!runnable.length && <option value="">{status?.channels.paid.configured ? "Нет поддержанных моделей" : "Нужен ключ Gemini"}</option>}
          {runnable.map(model => <option key={model.id} value={model.id}>{free ? model.displayName : geminiModelLabel(model)}</option>)}
        </select>
      </label>
      {selected && !free && <p className="geminiHint">{selected.availabilityNote} Тариф: {geminiRateLabel(selected.price)}. {selected.price.note}</p>}
      {channel === "paid" && selected && <p className="geminiHint">
        Оценка этого запроса: <strong>{geminiEstimateLabel(estimate, estimatePending)}</strong>
        {estimate?.reason ? ` · ${estimate.reason}` : " · считается сервером по промпту, вложениям и потолку ответа, до любых трат."}
      </p>}

      <label className="geminiField">{mode === "image" ? "Что нарисовать или как изменить вложенное изображение" : "Запрос"}
        <textarea rows={6} maxLength={mode === "image" ? 4000 : 8000} value={prompt} disabled={busy}
          placeholder={mode === "image" ? "Тёплый рассветный пейзаж в стиле акварели…" : "Разбери это изображение и предложи правки…"}
          onChange={event => { setPrompt(event.target.value); setConfirmed(false); }} />
      </label>

      {mode === "image"
        ? <><label className="geminiField">Соотношение сторон
            <select value={aspectRatio} disabled={busy} onChange={event => setAspectRatio(event.target.value)}>
              {["1:1", "3:4", "4:3", "9:16", "16:9"].map(value => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          <label className="geminiField">Размер
            <select value={size} disabled={busy} onChange={event => { setImageSize(event.target.value); setConfirmed(false); }}>
              {sizes.map(value => <option key={value} value={value}>{value}</option>)}
            </select>
          </label></>
        : <label className="geminiField">Максимум токенов ответа
            <input type="number" min={1} max={4096} value={maxTokens} disabled={busy}
              onChange={event => { setMaxTokens(Number(event.target.value)); setConfirmed(false); }} />
          </label>}

      <div className="geminiAttachments">
        <label className="geminiFileButton"><Paperclip size={16} /> Приложить изображение
          <input type="file" accept="image/png,image/jpeg,image/webp" multiple disabled={busy || attachments.length >= GEMINI_MAX_ATTACHMENTS}
            onChange={event => { addFiles(event.target.files); event.target.value = ""; }} />
        </label>
        <small>Только выбранные тобой файлы, до {GEMINI_MAX_ATTACHMENTS} штук. Панель не читает файлы по пути и ссылке; PDF, аудио и видео не отправляются.</small>
        <div className="geminiThumbs">
          {attachments.map((item, index) => <figure key={item.name + index}>
            <img src={item.dataUri} alt={item.name} />
            <figcaption>{item.name}
              <button type="button" aria-label={`Убрать ${item.name}`} disabled={busy}
                onClick={() => setAttachments(previous => previous.filter((_, position) => position !== index))}><Trash2 size={13} /></button>
            </figcaption>
          </figure>)}
        </div>
      </div>

      {channel === "paid" && <label className="geminiConfirm">
        <input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />
        <span>{geminiConfirmLabel(estimate, estimatePending)}</span>
      </label>}

      <button type="button" className="geminiPrimary" disabled={Boolean(block)} onClick={() => void run()}>
        {busy ? <LoaderCircle className="spin" size={18} /> : <Send size={18} />}
        {busy ? "Запрос выполняется…" : mode === "image" ? "Создать изображение" : "Отправить запрос"}
      </button>
      {block && <p className="geminiBlocked" role="status">{block}</p>}

      <div className="geminiHistory">
        {turns.map((turn, index) => <article key={index} className={"geminiTurn geminiTurn--" + turn.role}>
          <strong>{turn.role === "owner" ? "Ты" : turn.model ?? "Gemini"}</strong>
          <p>{turn.text}</p>
          {turn.image && <figure className="geminiResult">
            <img src={turn.image.dataBase64} alt={turn.image.filename} />
            <figcaption>
              <a href={turn.image.dataBase64} download={turn.image.filename}><Download size={14} /> Скачать {turn.image.filename}</a>
              <small>Сохранено сервером: {turn.image.savedAs}</small>
            </figcaption>
          </figure>}
          {turn.cost && <small className="geminiCost">{turn.cost}</small>}
        </article>)}
        {turns.length > 0 && <small>История живёт в этой вкладке: отдельного сервиса и хранилища переписки панель не заводит.</small>}
      </div>
    </section>}

    {mode === "catalog" && <section className="geminiPanel">
      <h2>Живой перечень Google</h2>
      <p className="geminiHint">{listingNote || "Список загружается только при настроенном ключе; ключ не раскрывается."}</p>
      <table className="geminiTable">
        <thead><tr><th>ID</th><th>Методы Google</th><th>Модальности</th><th>Состояние</th><th>Цена</th></tr></thead>
        <tbody>
          {models.map(model => <tr key={model.id}>
            <td><code>{model.id}</code><small>{model.displayName}</small></td>
            <td>{model.methods.join(", ") || "—"}</td>
            <td>{model.inputModalities.length || model.outputModalities.length
              ? `вход: ${model.inputModalities.join(", ") || "—"} → выход: ${model.outputModalities.join(", ") || "—"}`
              : "не нормализованы"}</td>
            <td><span className={"geminiState geminiState--" + model.availability}>{model.availability === "verified" ? "проверена вызовом" : model.availability === "adapter_supported" ? "поддержана адаптером" : "обнаружена"}</span><small>{model.availabilityNote}</small></td>
            <td>{geminiPriceLabel(model.price)}<small>{model.price.note}</small></td>
          </tr>)}
          {!models.length && <tr><td colSpan={5}>{listingNote || error ? "Моделей не получено." : "Читаю список моделей Google…"}</td></tr>}
        </tbody>
      </table>
      <h3>Модальности</h3>
      <ul className="geminiModalities">
        {(status?.modalities ?? []).map(item => <li key={item.id} className={"geminiModality--" + item.status}>
          <strong>{item.title}</strong> — {item.status === "supported" ? "поддержано" : "недоступно"}<small>{item.note}</small>
        </li>)}
      </ul>
    </section>}

    {error && <div className="geminiAlert" role="alert">{error}
      {loginNeeded && <button type="button" className="geminiRefresh" onClick={() => void requestOwnerLogin().catch(e => setError(String(e)))}>Войти как владелец</button>}
    </div>}
    {notice && <div className="geminiNote" role="status">{notice}</div>}
  </main>;
}
