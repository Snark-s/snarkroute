import { ArrowLeft, ArrowRight, Camera, Globe, Maximize, Minimize, RotateCw, X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { ownerHeaders } from "./AgentOpsPanel";
import { WorkshopVersions } from "./WorkshopVersions";
import "./snark-browser-page.css";

type Mode = "background" | "shared";
type Point = { x: number; y: number };
type Tab = {
  id: string;
  url: string;
  controller: "agent" | "owner";
  revision: number;
  pendingControl: boolean;
  busy: boolean;
  loading: boolean;
  privateInput: boolean;
  action?: string;
  viewport: { width: number; height: number };
  cursor?: Point;
  expiresAt: string;
  hardExpiresAt?: string;
  closed?: string;
  clipboard?: string;
  pendingSubmit?: { id: string; method: string; url: string };
  manualOutcome?: { url: string; method: string; state: "sending" | "responded" | "accepted" | "rejected" | "unknown"; status?: number; detail?: string; redirectOrigin?: string };
  blockedManualRequest?: { url: string; method: string; reason: string };
  draftSaved?: { at: string; count: number };
  draftError?: string;
  draftDirty?: boolean;
  draftAvailable?: boolean;
};
type Status = {
  mode: Mode;
  tabs: Tab[];
  lastClosed?: { reason: string };
  resources: { memoryMb?: number; maxMemoryMb: number };
};
const ACTIONS: Record<string, string> = { navigate: "Переходит на страницу", wait: "Ждёт элемент", fill: "Заполняет поле", select: "Выбирает вариант", check: "Меняет флажок", click: "Нажимает элемент", upload: "Загружает файл" };
const SUBMISSION = { sending: "Запрос отправляется", responded: "Получен HTTP-ответ", accepted: "Сайт подтвердил приём", rejected: "Сайт отклонил данные", unknown: "Исход отправки неизвестен. Повтор заблокирован." } as const;

export function SnarkBrowserPage({ apiBase }: { apiBase: string }) {
  const base = apiBase + "/api/snarkbrowser/owner";
  const [status, setStatus] = useState<Status>();
  const [tab, setTab] = useState<Tab>();
  const [frame, setFrame] = useState("");
  const [snapshot, setSnapshot] = useState("");
  const [visible, setVisible] = useState(!document.hidden);
  const [error, setError] = useState("");
  const [address, setAddress] = useState<string>();
  const [zoom, setZoom] = useState(100);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cursor, setCursor] = useState<Point>();
  const image = useRef<HTMLImageElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const screen = useRef<HTMLElement>(null);
  const composition = useRef(false);
  const moveAt = useRef(0);
  const click = useRef<{ at: number; point: Point; button: number; count: number }>();
  const sending = useRef<Promise<unknown>>(Promise.resolve());
  const queued = useRef(0);
  const generation = useRef(0);
  const canInput = Boolean(tab && !tab.closed && tab.controller === "owner" && !tab.pendingControl);
  const id = tab?.id;

  async function request(path: string, body?: unknown, signal = AbortSignal.timeout(15_000)) {
    return fetch(base + path, {
      headers: { ...await ownerHeaders(), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body), signal, cache: "no-store",
    });
  }

  async function json<T>(path: string, body?: unknown) {
    const response = await request(path, body);
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error?.message ?? "Браузер недоступен.");
    return data as T;
  }

  function updateTab(next?: Tab) {
    setTab(previous => next && previous?.id === next.id && previous.revision > next.revision ? previous : next);
  }

  useEffect(() => {
    const title = document.title;
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    const href = icon?.getAttribute("href"), mime = icon?.getAttribute("type");
    document.title = "Браузер ChatGPT";
    if (icon) { icon.href = "/snarkbrowser-icon.svg"; icon.type = "image/svg+xml"; }
    return () => {
      document.title = title;
      if (icon && href && mime) { icon.href = href; icon.type = mime; }
    };
  }, []);

  useEffect(() => {
    const visibility = () => setVisible(!document.hidden);
    const fullscreen = () => setFull(document.fullscreenElement === screen.current);
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("fullscreenchange", fullscreen);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("fullscreenchange", fullscreen);
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    let timer = 0;
    const poll = async () => {
      const current = generation.current;
      try {
        const next = await json<Status>("/live");
        if (!stopped && current === generation.current) {
          setStatus(next);
          setTab(previous => {
            const chosen = next.tabs.find(tab => tab.id === previous?.id) ?? next.tabs[0];
            if (!chosen && previous && !previous.closed) return { ...previous, closed: next.lastClosed?.reason ?? "Вкладка потеряна при перезапуске сервера." };
            return chosen && previous?.id === chosen.id && previous.revision > chosen.revision ? previous : chosen;
          });
        }
      } catch (reason) {
        if (!stopped) setError(String(reason instanceof Error ? reason.message : reason));
      } finally { if (!stopped) timer = window.setTimeout(poll, 650); }
    };
    void poll();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [base, visible]);

  useEffect(() => {
    setFrame("");
    setCursor(undefined);
    if (!id || !visible || tab?.closed) return;
    let stopped = false;
    let next = 0;
    let controller = new AbortController();
    const poll = async () => {
      const began = performance.now();
      controller = new AbortController();
      try {
        const response = await request(`/live/${id}/frame`, undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]));
        if (response.ok && response.headers.get("content-type")?.startsWith("image/")) {
          const blob = await response.blob();
          if (!stopped) setFrame(URL.createObjectURL(blob));
        }
      } catch { /* The status poll shows connection loss; retry the next frame. */ }
      finally { if (!stopped) next = window.setTimeout(poll, Math.max(40, 260 - (performance.now() - began))); }
    };
    void poll();
    return () => { stopped = true; controller.abort(); window.clearTimeout(next); };
  }, [base, id, visible, tab?.closed]);

  useEffect(() => () => { if (frame) URL.revokeObjectURL(frame); }, [frame]);
  useEffect(() => () => { if (snapshot) URL.revokeObjectURL(snapshot); }, [snapshot]);

  function input(event: Record<string, unknown>, quiet = false) {
    if (!tab || !canInput) return Promise.resolve(undefined);
    if (quiet && queued.current > 4) return Promise.resolve(undefined);
    const { id, revision } = tab;
    const send = () => json<{ tab: Tab }>(`/live/${id}/input`, { revision, event });
    // Confirmation must bypass an input that triggered a navigation waiting on that confirmation.
    const operation = event.type === "confirm" ? send() : sending.current.then(send);
    if (event.type !== "confirm") {
      queued.current++;
      sending.current = operation.catch(() => undefined).finally(() => { queued.current--; });
    }
    return operation.then(({ tab: next }) => {
      if (!quiet || next.privateInput && !tab.privateInput) updateTab(next);
      return next;
    }).catch(reason => { if (!quiet) setError(reason instanceof Error ? reason.message : String(reason)); });
  }

  async function control(control: "take" | "private" | "release" | "close") {
    if (!id) return;
    setBusy(true);
    setError("");
    generation.current++;
    try { updateTab((await json<{ tab: Tab }>(`/live/${id}/control`, { control })).tab); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { generation.current++; setBusy(false); }
  }

  async function changeMode(mode: Mode) {
    setBusy(true);
    generation.current++;
    try {
      await json("/live/mode", { mode });
      setStatus(previous => previous && { ...previous, mode });
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { generation.current++; setBusy(false); }
  }

  function coords(event: { clientX: number; clientY: number }) {
    if (!tab || !image.current) return;
    const box = image.current.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = Math.floor((event.clientX - box.left) * tab.viewport.width / box.width);
    const y = Math.floor((event.clientY - box.top) * tab.viewport.height / box.height);
    return { x: Math.max(0, Math.min(x, tab.viewport.width - 1)), y: Math.max(0, Math.min(y, tab.viewport.height - 1)) };
  }

  function pointer(event: PointerEvent<HTMLImageElement>, type: "move" | "down" | "up") {
    if (!canInput) return;
    const point = coords(event);
    if (!point) return;
    if (type === "move") {
      setCursor(point);
      if (performance.now() - moveAt.current < 45) return;
      moveAt.current = performance.now();
      void input({ type, ...point }, true);
      return;
    }
    event.preventDefault();
    setCursor(point);
    const button = (["left", "middle", "right"] as const)[event.button];
    if (!button) return;
    if (type === "down") {
      keyboard.current?.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      const at = performance.now(), last = click.current;
      const count = last && last.count === 1 && last.button === event.button && at - last.at < 450 &&
        Math.hypot(last.point.x - point.x, last.point.y - point.y) < 5 ? 2 : 1;
      click.current = { at, count, point, button: event.button };
    }
    void input({ type, ...point, button, count: click.current?.count ?? 1 });
  }

  useEffect(() => {
    const viewport = image.current;
    if (!viewport || !canInput) return;
    const wheel = (event: WheelEvent) => {
      const point = coords(event);
      if (!point) return;
      event.preventDefault();
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 700 : 1;
      const limit = (delta: number) => Math.min(3000, Math.max(-3000, delta * factor));
      void input({ type: "wheel", ...point, dx: limit(event.deltaX), dy: limit(event.deltaY) }, true);
    };
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => viewport.removeEventListener("wheel", wheel);
  }, [id, canInput, Boolean(frame), tab?.revision]);

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.key === "Process" || event.key === "Dead") return;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.code === "KeyV") return;
    if (mod && event.code === "KeyC") {
      event.preventDefault();
      void input({ type: "copy" }).then(async result => {
        if (result?.clipboard) await navigator.clipboard.writeText(result.clipboard);
      }).catch(() => setError("Скопировать выделение в буфер обмена не удалось."));
      return;
    }
    if (event.key.length === 1 && (!mod && !event.altKey || event.getModifierState("AltGraph"))) return;
    if (["Shift", "Control", "Alt", "Meta", "AltGraph"].includes(event.key)) return;
    event.preventDefault();
    const character = /^Key[A-Z]$/.test(event.code) && mod ? event.code.slice(-1).toLowerCase() : event.key;
    const key = [mod && "Control", event.altKey && "Alt", event.shiftKey && "Shift", character].filter(Boolean).join("+");
    if (key.length <= 40) void input({ type: "key", key, phase: "press" });
  }

  function typeText(value: string) {
    if (value) void input({ type: "text", text: value.slice(0, 8000) });
  }

  async function showSnapshot() {
    try {
      const { journal } = await json<{ journal: Array<{ action: string; screenshot?: string }> }>("");
      const file = journal.find(row => row.action === "draft_snapshot" && row.screenshot)?.screenshot;
      if (!file) throw new Error("Сохранённых снимков черновика пока нет.");
      const response = await request("/screenshots/" + file);
      if (!response.ok) throw new Error("Снимок недоступен.");
      setSnapshot(URL.createObjectURL(await response.blob()));
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  }

  const shownCursor = canInput ? cursor ?? tab?.cursor : tab?.cursor;
  const currentAction = tab?.pendingControl ? "Ожидает завершения шага" : tab?.loading ? "Загружается" :
    tab?.controller === "owner" ? tab.privateInput ? "Приватное управление" : "Управляет владелец" :
      tab ? tab.action ? ACTIONS[tab.action] ?? "ChatGPT выполняет действие" : "Управляет ChatGPT" : "Нет открытой вкладки";
  const buttonNames = { back: "Назад", forward: "Вперёд", reload: "Обновить" } as const;
  return <main className="sbPage">
    <header className="sbPageHeader">
      <a href="/"><ArrowLeft size={18} /> Мастерская</a>
      <h1><Globe size={23} /> Браузер ChatGPT</h1>
      <button type="button" onClick={() => void showSnapshot()}><Camera size={17} /> Последний снимок</button>
    </header>
    <WorkshopVersions apiBase={apiBase} browser />
    <div className="sbBar">
      {(["back", "forward", "reload"] as const).map(type => {
        const Icon = type === "back" ? ArrowLeft : type === "forward" ? ArrowRight : RotateCw;
        return <button type="button" key={type} title={buttonNames[type]} aria-label={buttonNames[type]} disabled={!canInput} onClick={() => void input({ type })}><Icon size={17} /></button>;
      })}
      <form onSubmit={event => { event.preventDefault(); if (address?.trim()) void input({ type: "navigate", url: address.trim() }); setAddress(undefined); }}>
        <input aria-label="Адрес страницы" type="url" spellCheck={false} value={address ?? tab?.url ?? ""} readOnly={!canInput}
          placeholder="Адрес страницы" onChange={event => setAddress(event.target.value)} />
      </form>
      <fieldset aria-label="Режим браузера">
        {(["background", "shared"] as const).map(mode => <button type="button" key={mode} aria-pressed={status?.mode === mode}
          disabled={busy || !status} onClick={() => void changeMode(mode)}>{mode === "background" ? "Фоновый" : "Совместный"}</button>)}
      </fieldset>
      <button type="button" title="Закрыть вкладку" aria-label="Закрыть вкладку" disabled={!tab || busy || Boolean(tab.closed)} onClick={() => void control("close")}><X size={18} /></button>
    </div>
    {(status?.tabs.length ?? 0) > 1 && <nav className="sbTabs" aria-label="Открытые вкладки">
      {status!.tabs.map(item => <button key={item.id} aria-pressed={item.id === id} onClick={() => { setAddress(undefined); updateTab(item); }}>{item.url || "Новая вкладка"}</button>)}
    </nav>}
    <div className="sbState">
      <span role="status"><i data-active={tab?.busy || tab?.loading} /> {currentAction}</span>
      <span>{status?.resources.memoryMb === undefined ? "" : `Chromium ${status.resources.memoryMb} / ${status.resources.maxMemoryMb} МБ`}</span>
      {tab && !tab.closed && <time dateTime={tab.expiresAt}>До {new Date(tab.expiresAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}</time>}
      {canInput && tab?.hardExpiresAt && <button type="button" disabled={tab.hardExpiresAt === tab.expiresAt}
        title={`Предельный срок до ${new Date(tab.hardExpiresAt).toLocaleTimeString("ru-RU")}`}
        onClick={() => void input({ type: "extend" })}>Продлить ожидание</button>}
      {canInput && !tab?.privateInput && <button type="button" disabled={busy} onClick={() => void control("private")}>Приватный ввод</button>}
      <button type="button" disabled={!tab || busy || Boolean(tab.closed || tab.pendingControl || tab.privateInput)} onClick={() => void control(canInput ? "release" : "take")}>
        {canInput ? "Вернуть управление ChatGPT" : "Взять управление"}
      </button>
    </div>
    {error && <div className="sbNotice" role="alert">{error}<button type="button" onClick={() => setError("")} aria-label="Скрыть сообщение"><X size={16} /></button></div>}
    {tab && !tab.closed && Date.parse(tab.expiresAt) - Date.now() < 120_000 && <div className="sbNotice" role="alert">Срок жизни вкладки скоро истечёт. {tab.draftDirty ? "Последние изменения ещё не сохранены." : "Время сохранения черновика указано в строке состояния."}</div>}
    {tab?.blockedManualRequest && <div className="sbNotice" role="alert">{tab.blockedManualRequest.reason} <strong>{tab.blockedManualRequest.method} {tab.blockedManualRequest.url}</strong></div>}
    {tab && !tab.closed && !tab.privateInput && <div className="sbState">
      <span>{tab?.draftSaved ? `Черновик сохранён · ${new Date(tab.draftSaved.at).toLocaleTimeString("ru-RU")} · полей: ${tab.draftSaved.count}` : "Черновик ещё не сохранён"}</span>
      {tab.draftDirty && <span role="status">Есть несохранённые изменения</span>}
      {tab.draftAvailable && !tab.draftSaved && <span>Доступен черновик этой страницы. Возьмите управление, чтобы восстановить его.</span>}
      <button type="button" disabled={!canInput} onClick={() => void input({ type: "saveDraft" })}>Сохранить черновик</button>
      <button type="button" disabled={!canInput || tab.draftAvailable === false || Boolean(tab.manualOutcome || tab.pendingSubmit)} onClick={() => {
        if (window.confirm("Восстановить последний сохранённый черновик именно этой страницы? Текущие значения будут заменены. Согласия не восстанавливаются, отправки не будет.")) void input({ type: "restoreDraft" });
      }}>Восстановить черновик</button>
    </div>}
    {tab?.draftError && <div className="sbNotice" role="alert">{tab.draftError}</div>}
    {tab?.pendingSubmit && <div className="sbNotice" role="alert">
      <span>Сайт запрашивает отправку данных на <strong>{tab.pendingSubmit.method} {tab.pendingSubmit.url}</strong>. Проверь адрес получателя перед подтверждением.</span>
      <button type="button" onClick={() => void input({ type: "confirm", requestId: tab.pendingSubmit?.id, send: true })}>Отправить один раз</button>
      <button type="button" onClick={() => void input({ type: "confirm", requestId: tab.pendingSubmit?.id, send: false })}>Отменить</button>
    </div>}
    {tab?.manualOutcome && <div className="sbNotice" role="status">
      <span><strong>{tab.manualOutcome.method} {tab.manualOutcome.url}</strong> · {SUBMISSION[tab.manualOutcome.state]}
        {tab.manualOutcome.status !== undefined ? ` · HTTP ${tab.manualOutcome.status}` : ""}
        {tab.manualOutcome.redirectOrigin ? ` · перенаправление на ${tab.manualOutcome.redirectOrigin}` : ""}
        {tab.manualOutcome.detail ? ` · ${tab.manualOutcome.detail}` : ""}</span>
    </div>}
    <section ref={screen} className="sbScreen" aria-label="Живая страница">
      <div className="sbCanvas">
        {frame && tab && !tab.closed ? <div className="sbPicture" style={{ "--zoom": zoom / 100, "--viewport-ratio": tab.viewport.width / tab.viewport.height } as CSSProperties}>
          <img ref={image} src={frame} draggable={false} alt="Живой кадр открытой вкладки" className={canInput ? "sbInteractive" : ""}
            onPointerMove={event => pointer(event, "move")} onPointerDown={event => pointer(event, "down")} onPointerUp={event => pointer(event, "up")}
            onPointerCancel={() => void input({ type: "reset" }, true)} onContextMenu={event => event.preventDefault()} />
          {shownCursor && <span className="sbCursor" aria-hidden="true" style={{ left: `${shownCursor.x / tab.viewport.width * 100}%`, top: `${shownCursor.y / tab.viewport.height * 100}%` }}>➤</span>}
          <textarea ref={keyboard} className="sbKeyboard" aria-label="Ввод на странице" tabIndex={canInput ? 0 : -1} autoComplete="off" spellCheck={false}
            onKeyDown={keyDown} onBlur={() => void input({ type: "reset" }, true)}
            onPaste={event => { event.preventDefault(); typeText(event.clipboardData.getData("text/plain")); }}
            onCompositionStart={() => { composition.current = true; }}
            onCompositionEnd={event => { composition.current = false; typeText(event.currentTarget.value || event.data); event.currentTarget.value = ""; }}
            onChange={event => { if (!composition.current) { typeText(event.currentTarget.value); event.currentTarget.value = ""; } }} />
        </div> : <div className="sbEmpty"><Globe size={34} /><p>{tab && !tab.closed ? "Ожидаем первый кадр…" : tab?.closed ?? status?.lastClosed?.reason ?? "Совместная вкладка появится после открытия из ChatGPT."}</p></div>}
      </div>
      <div className="sbZoom">
        <button type="button" onClick={() => setZoom(value => Math.max(25, value - 25))} aria-label="Уменьшить">−</button>
        <button type="button" onClick={() => setZoom(100)} aria-label="Сбросить масштаб">{zoom}%</button>
        <button type="button" onClick={() => setZoom(value => Math.min(250, value + 25))} aria-label="Увеличить">+</button>
        <button type="button" title={full ? "Выйти из полноэкранного режима" : "На весь экран"} aria-label={full ? "Выйти из полноэкранного режима" : "На весь экран"}
          onClick={() => void (full ? document.exitFullscreen() : screen.current?.requestFullscreen())?.catch(() => setError("Полноэкранный режим недоступен."))}>{full ? <Minimize size={16} /> : <Maximize size={16} />}</button>
      </div>
    </section>
    {snapshot && <div className="sbOverlay" role="dialog" aria-modal="true" aria-label="Последний снимок черновика">
      <button type="button" onClick={() => setSnapshot("")}><X size={18} /> Закрыть снимок</button><img src={snapshot} alt="Сохранённый снимок черновика" />
    </div>}
  </main>;
}
