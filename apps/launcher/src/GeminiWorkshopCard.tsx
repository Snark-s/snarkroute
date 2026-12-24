import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, Download, FileText, LoaderCircle, Maximize2, Minimize2, Paperclip, RefreshCw, Send, Sparkles, Trash2 } from "lucide-react";
import { OwnerLoginRequired, ownerHeaders, requestOwnerLogin } from "./AgentOpsPanel";
import {
  geminiAttachmentError,
  geminiAttachmentType,
  GEMINI_ATTACHMENT_TOTAL_BYTES,
  geminiBudgetLine,
  geminiFreeModels,
  geminiHistory,
  geminiModelLabel,
  geminiModelName,
  geminiPriceLabel,
  geminiPriceLine,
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
type Attachment = { name: string; dataUri: string; size: number };
type ChatTurn = { role: "owner" | "gemini"; text: string; channel: "paid" | "free"; chat: boolean; pending?: boolean; model?: string; cost?: string; image?: { dataBase64: string; filename: string; savedAs: string } };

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
  const [dragging, setDragging] = useState(false);
  const [full, setFull] = useState(false);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loginNeeded, setLoginNeeded] = useState(false);
  const [estimate, setEstimate] = useState<GeminiPanelEstimate | null>(null);
  const [estimatePending, setEstimatePending] = useState(false);
  const loading = useRef<Promise<void> | null>(null);
  const estimateRequest = useRef(0);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }); }, [turns, mode]);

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

  function addFiles(files: FileList | File[] | null) {
    if (!files?.length) return;
    setError("");
    let total = attachments.reduce((sum, item) => sum + item.size, 0);
    for (const file of Array.from(files).slice(0, GEMINI_MAX_ATTACHMENTS)) {
      const problem = geminiAttachmentError(file, mode === "image")
        ?? ((total += file.size) > GEMINI_ATTACHMENT_TOTAL_BYTES ? `${file.name}: все вложения вместе — не больше ${GEMINI_ATTACHMENT_TOTAL_BYTES / (1024 * 1024)} МиБ.` : null);
      if (problem) { setError(problem); continue; }
      const reader = new FileReader();
      reader.onload = () => setAttachments(previous => previous.length >= GEMINI_MAX_ATTACHMENTS ? previous : [...previous, { name: file.name, size: file.size, dataUri: `data:${geminiAttachmentType(file)};base64,${String(reader.result).split(",")[1] ?? ""}` }]);
      reader.onerror = () => setError(`Не удалось прочитать ${file.name}.`);
      reader.readAsDataURL(file);
    }
  }

  /** Files dropped anywhere on the page or pasted from the clipboard become attachments. */
  const accept = useRef<(files: File[]) => void>(() => {});
  accept.current = files => {
    if (mode === "catalog" || busy) return;
    addFiles(files);
    if (attachments.length + files.length > GEMINI_MAX_ATTACHMENTS) setNotice(`Приложить можно не больше ${GEMINI_MAX_ATTACHMENTS} файлов.`);
  };
  useEffect(() => {
    const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
    const over = (event: DragEvent) => { if (hasFiles(event)) { event.preventDefault(); setDragging(true); } };
    const leave = (event: DragEvent) => { if (!event.relatedTarget) setDragging(false); };
    const drop = (event: DragEvent) => {
      setDragging(false);
      if (!hasFiles(event)) return;
      event.preventDefault();
      accept.current(Array.from(event.dataTransfer!.files));
    };
    const paste = (event: ClipboardEvent) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (!files.length) return;
      event.preventDefault();
      accept.current(files);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    window.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
      window.removeEventListener("paste", paste);
    };
  }, []);

  /** Whole-window view: only the conversation stays. Esc brings the rest of the page back. */
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setFull(false); };
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("keydown", key); };
  }, []);

  const free = channel === "free" && mode !== "image";
  const runnable = free ? geminiFreeModels(status ?? undefined) : geminiRunnableModels(models, mode === "image" ? "image" : "text");
  const selected = free ? runnable.find(model => model.id === freeModel) ?? runnable[0] : runnable.find(model => model.id === (mode === "image" ? imageModel : textModel));
  const sizes = mode === "image" && selected?.price.rate?.kind === "image" ? Object.keys(selected.price.rate.sizes ?? { "1K": 0 }) : [];
  const size = sizes.includes(imageSize) ? imageSize : sizes[0] ?? "1K";
  const selectedId = selected?.id ?? "";
  const attachmentKey = attachments.map(item => item.dataUri.length).join(",");

  /** Earlier turns that go along with the next question, and so are part of its price. */
  const history = mode === "chat" ? geminiHistory(turns, free ? "free" : "paid") : [];
  const historyKey = history.map(turn => turn.text.length).join(",");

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
            ...(mode === "image" ? { aspectRatio, imageSize: size } : { maxTokens, history })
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
  }, [call, mode, channel, selectedId, prompt, maxTokens, aspectRatio, size, attachmentKey, attachments, busy, historyKey]);

  const block = geminiSubmitBlock({
    channel, prompt, model: selected, busy, status: status ?? undefined,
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
    const asked: ChatTurn = { role: "owner", channel: free ? "free" : "paid", chat: mode === "chat", text: question + (attachments.length ? ` · вложений: ${attachments.length}` : "") };
    setTurns(previous => [...previous, { ...asked, pending: true }]);
    setPrompt("");
    try {
      const payload = {
        channel, model: selected!.id, prompt: question,
        ...(attachments.length ? { attachments: attachments.map(item => item.dataUri) } : {}),
        ...(channel === "paid" ? { confirm: GEMINI_PAID_CONFIRM } : {}),
        ...(mode === "image" ? { aspectRatio, imageSize: size } : { maxTokens, history })
      };
      const result = await call(mode === "image" ? "image" : "chat", payload) as {
        text?: string; image?: { dataBase64: string; filename: string; savedAs: string };
        actualUsd: number | null; estimatedUsd: number; model: string; budget: GeminiPanelStatus["budget"];
      };
      setTurns(previous => [...previous.filter(turn => !turn.pending), asked, {
        role: "gemini", channel: asked.channel, chat: asked.chat,
        text: result.text || (result.image ? "Изображение готово." : "Пустой ответ."),
        model: result.model,
        cost: result.estimatedUsd === 0 ? "бесплатный канал" : `оценка ${result.estimatedUsd.toFixed(4)} $${result.actualUsd !== null ? ` · факт ${result.actualUsd.toFixed(6)} $` : ""}`,
        ...(result.image ? { image: result.image } : {})
      }]);
      setAttachments([]);
      if (status) setStatus({ ...status, budget: result.budget });
      void refresh(false);
    } catch (e) {
      // The question goes back into the input so a refusal never eats it.
      setTurns(previous => previous.filter(turn => !turn.pending));
      setPrompt(question);
      setError(String(e instanceof Error ? e.message : e));
    } finally { setBusy(false); }
  }

  const alerts = <>
    {error && <div className="geminiAlert" role="alert">{error}
      {loginNeeded && <button type="button" className="geminiRefresh" onClick={() => void requestOwnerLogin().catch(e => setError(String(e)))}>Войти как владелец</button>}
    </div>}
    {notice && <div className="geminiNote" role="status">{notice}</div>}
  </>;

  return <main className={"launcherPage geminiPage" + (mode === "catalog" ? "" : " geminiPage--chat") + (full && mode !== "catalog" ? " geminiPage--full" : "")}>
    <header className="geminiHeader">
      <button type="button" className="geminiBack" onClick={() => { location.href = "/"; }}><ArrowLeft size={18} /> Мастерская</button>
      <div className="geminiIdentity">
        <img src="/gemini-icon.svg" alt="" />
        <h1>Gemini</h1>
        <span className="geminiEyebrow"><Sparkles size={14} /> GOOGLE AI API · БЕЗ AI STUDIO</span>
      </div>
      <button type="button" className="geminiRefresh" disabled={busy} onClick={() => void refresh(true)}>
        <RefreshCw size={16} /> Обновить
      </button>
    </header>

    <section className="geminiChannels">
      <div className={"geminiChannel" + (channel === "paid" ? " active" : "")}>
        <label><input type="radio" name="gemini-channel" checked={channel === "paid"} onChange={() => { setChannel("paid"); }} />
          <strong>Платный канал</strong></label>
        <small>{geminiBudgetLine(status ?? undefined)}</small>
      </div>
      <div className={"geminiChannel" + (channel === "free" ? " active" : "")}>
        <label><input type="radio" name="gemini-channel" disabled={!status?.channels.free.selectable}
          checked={channel === "free"} onChange={() => { setChannel("free"); }} />
          <strong>Бесплатный канал (Helium, Hydrogen)</strong></label>
        <small>{status?.channels.free.status ?? "состояние неизвестно"} · личное сюда не отправляй: Google может учиться на присланном</small>
      </div>
    </section>

    <details className="geminiAbout">
      <summary>Что бесплатно, что платно и откуда берутся деньги</summary>
      <p>{status?.googleOne}</p>
      <p><a href="https://me.developers.google.com/benefits" target="_blank" rel="noreferrer">Получить и проверить кредиты подписки</a>
        {" · "}<a href="https://aistudio.google.com/" target="_blank" rel="noreferrer">Баланс и лимиты в AI Studio</a></p>
      <p>Платный: {status?.channels.paid.status ?? "состояние неизвестно"} · {status?.channels.paid.keyEnv}. {status?.channels.paid.note}</p>
      <p>Бесплатный: ключ {status?.channels.free.keyEnv}. {status?.channels.free.note}</p>
    </details>

    <div className="geminiTabs" role="tablist" aria-label="Режим Gemini">
      {([["chat", "Чат и вложения"], ["image", "Изображения"], ["catalog", "Живой список моделей"]] as const).map(([id, label]) =>
        <button key={id} type="button" role="tab" aria-selected={mode === id} onClick={() => { setMode(id); setNotice(""); }}>{label}</button>)}
    </div>

    {mode !== "catalog" && <section className="geminiPanel geminiChat">
      <label className="geminiField">Модель
        <select value={selectedId} disabled={busy || !runnable.length}
          onChange={event => { if (mode === "image") setImageModel(event.target.value); else if (free) setFreeModel(event.target.value); else setTextModel(event.target.value); }}>
          {!runnable.length && <option value="">{status?.channels.paid.configured ? "Нет поддержанных моделей" : "Нужен ключ Gemini"}</option>}
          {runnable.map(model => <option key={model.id} value={model.id}>{free ? model.displayName : geminiModelLabel(model)}</option>)}
        </select>
      </label>
      <button type="button" className="geminiRefresh geminiFullButton" onClick={() => setFull(!full)}>
        {full ? <Minimize2 size={15} /> : <Maximize2 size={15} />} {full ? "Свернуть" : "На всё окно"}
      </button>
      <div className="geminiHistory" ref={log}>
        {!turns.length && <p className="geminiEmpty">Диалог появится здесь.</p>}
        {turns.map((turn, index) => <article key={index} className={"geminiTurn geminiTurn--" + turn.role}>
          <strong>{turn.role === "owner" ? "Ты" : turn.model ? geminiModelName(turn.model) : "Gemini"}</strong>
          <p>{turn.text}</p>
          {turn.image && <figure className="geminiResult">
            <img src={turn.image.dataBase64} alt={turn.image.filename} />
            <figcaption>
              <a href={turn.image.dataBase64} download={turn.image.filename}><Download size={14} /> Скачать {turn.image.filename}</a>
              <small>Сохранено сервером: {turn.image.savedAs}</small>
            </figcaption>
          </figure>}
          {turn.cost && <small className="geminiCost">{turn.model} · {turn.cost}</small>}
        </article>)}
        {busy && <p className="geminiEmpty"><LoaderCircle className="spin" size={16} /> {selected ? geminiModelName(selected.id) : "Gemini"} отвечает…</p>}
      </div>

      <div className={"geminiComposer" + (dragging ? " geminiComposer--drop" : "")}>
        {alerts}
        {attachments.length > 0 && <div className="geminiThumbs">
          {attachments.map((item, index) => <figure key={item.name + index}>
            {item.dataUri.startsWith("data:image/") ? <img src={item.dataUri} alt={item.name} /> : <FileText size={34} />}
            <figcaption>{item.name}
              <button type="button" aria-label={`Убрать ${item.name}`} disabled={busy}
                onClick={() => setAttachments(previous => previous.filter((_, position) => position !== index))}><Trash2 size={13} /></button>
            </figcaption>
          </figure>)}
        </div>}

        <textarea rows={3} maxLength={mode === "image" ? 4000 : 8000} value={prompt} disabled={busy}
          aria-label={mode === "image" ? "Что нарисовать или как изменить вложенное изображение" : "Запрос"}
          placeholder={mode === "image" ? "Что нарисовать или как изменить картинку. Картинку можно перетащить сюда или вставить Ctrl+V" : "Напиши сюда: Enter — отправить, Shift+Enter — новая строка. Файл можно перетащить или вставить Ctrl+V"}
          onChange={event => { setPrompt(event.target.value); }}
          onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void run(); } }} />

        <div className="geminiToolbar">
          <label className="geminiFileButton" title={`До ${GEMINI_MAX_ATTACHMENTS} файлов: ${mode === "image" ? "PNG, JPEG, WebP" : "картинки, PDF, видео, аудио, текст"}`}><Paperclip size={16} /> {mode === "image" ? "Картинка" : "Файл"}
            <input type="file" accept={mode === "image" ? "image/png,image/jpeg,image/webp" : undefined} multiple disabled={busy || attachments.length >= GEMINI_MAX_ATTACHMENTS}
              onChange={event => { addFiles(event.target.files); event.target.value = ""; }} />
          </label>
          {mode === "image"
            ? <><label>Стороны
                <select value={aspectRatio} disabled={busy} onChange={event => setAspectRatio(event.target.value)}>
                  {["1:1", "3:4", "4:3", "9:16", "16:9"].map(value => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <label>Размер
                <select value={size} disabled={busy} onChange={event => { setImageSize(event.target.value); }}>
                  {sizes.map(value => <option key={value} value={value}>{value}</option>)}
                </select>
              </label></>
            : <label>Токенов в ответе до
                <input type="number" min={1} max={4096} value={maxTokens} disabled={busy}
                  onChange={event => { setMaxTokens(Number(event.target.value)); }} />
              </label>}
          <button type="button" className="geminiPrimary" disabled={Boolean(block)} onClick={() => void run()}>
            {busy ? <LoaderCircle className="spin" size={18} /> : <Send size={18} />}
            {busy ? "Запрос выполняется…" : mode === "image" ? "Создать изображение" : "Отправить"}
          </button>
        </div>

        {channel === "paid" && prompt.trim() && <small className="geminiHint geminiPrice">{geminiPriceLine(estimate, estimatePending)}</small>}
        {block && prompt.trim() && <p className="geminiBlocked" role="status">{block}</p>}
        {mode === "chat"
          ? <div className="geminiMemory">
              <small className="geminiHint">{history.length
                ? `Модель видит прошлых реплик: ${history.length}. Они входят в цену каждого нового вопроса; файлы из них повторно не отправляются: для нового вопроса по файлу приложи его снова.`
                : "Начало разговора: прошлых реплик к вопросу не прикладывается."}</small>
              {turns.length > 0 && <button type="button" className="geminiRefresh" disabled={busy} onClick={() => { setTurns([]); }}>Новый разговор</button>}
            </div>
          : <small className="geminiHint">Картинки рисуются по одному запросу, переписка к нему не прикладывается.</small>}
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

    {mode === "catalog" && alerts}
  </main>;
}
