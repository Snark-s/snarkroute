import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, Flame, LoaderCircle, RefreshCw, Send } from "lucide-react";
import { OwnerLoginRequired, ownerHeaders, requestOwnerLogin } from "./AgentOpsPanel";
import { classifyEmberChatFailure, canResumeAfterTopup, type EmberChatFailure } from "./ember-chat-failure";
import { parseEmberResponse, remainingOutputTokens } from "./ember-response";
import { gatewayCreditFromError, type GatewayObservation } from "./ember-finance";
import "./EmberWorkshopCard.css";

type NodeStatus = {
  node: { active: boolean; ready: boolean };
  client: { installed: boolean; diagnostic: string };
  observation: string | null;
  snapshotAt: string;
};
type Model = { id: string; label: string };
type EmberAccount = {balance:number; stake:number; address_prefix:string};
type FinanceSnapshot = {
  ok:boolean; unit:"sub"; subPerSpark:number;
  consumer:EmberAccount; node:EmberAccount;
  gatewayCredit:{ available:null; source:"unavailable"; note:string };
  snapshotAt:string; testnet:boolean;
};
const SITE_OBSERVATION_KEY = "snarkroute.ember.gatewayCreditLastObserved.v1";
function storedGatewayObservation():GatewayObservation|null {
  try {
    const raw=JSON.parse(localStorage.getItem(SITE_OBSERVATION_KEY)??"null") as Partial<GatewayObservation>|null;
    if(raw && Number.isSafeInteger(raw.available) &&
      Number.isSafeInteger(raw.required) && Number(raw.required)>=0 &&
      typeof raw.observedAt==="string" && !Number.isNaN(Date.parse(raw.observedAt))) {
      return raw as GatewayObservation;
    }
  } catch { /* Storage may be disabled; absence is fine. */ }
  return null;
}
const CONFIRM_PUBLIC = "I UNDERSTAND EMBER REQUESTS MAY BE PUBLIC";
const SETUP: Record<string, string> = {
  init: "CREATE SEPARATE CONSUMER KEY",
  faucet: "CLAIM TESTNET FAUCET ONCE",
  fund: "TRANSFER 0.001 TESTNET SPARK",
  topup: "TRANSFER 1000 TESTNET SUB TO SITE CREDIT",
};

export function EmberWorkshopTile() {
  return <div className="appCard amber">
    <button type="button" className="cardMain" onClick={() => { location.href = "/ember"; }} aria-label="Открыть Ember">
      <span className="cardGlow" />
      <span className="appIcon branded"><img src="/ember-icon.svg" alt="" /></span>
      <span className="appCopy">
        <strong>Ember</strong>
        <small>Децентрализованный ИИ · нода и тестовый чат</small>
      </span>
      <span className="cardFooter"><span className="status">Открыть</span><ArrowUpRight /></span>
    </button>
  </div>;
}

export function EmberWorkshopPage({ apiBase }: { apiBase: string }) {
  const [mode, setMode] = useState<"node" | "chat" | "setup">("chat");
  const [status, setStatus] = useState<NodeStatus | null>(null);
  const [finances, setFinances] = useState<FinanceSnapshot | null>(null);
  const [financeBusy, setFinanceBusy] = useState(false);
  const [financeError, setFinanceError] = useState("");
  const financeRequest = useRef<Promise<void> | null>(null);
  const [siteObservation,setSiteObservation]=useState<GatewayObservation|null>(storedGatewayObservation);
  const [models, setModels] = useState<Model[]>([]);
  const [model, setModel] = useState("");
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState("");
  const [ownerLoginNeeded, setOwnerLoginNeeded] = useState(false);
  const modelsRequest = useRef<Promise<void> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [prompt, setPrompt] = useState("");
  const [response, setResponse] = useState("");
  const [responseLimit, setResponseLimit] = useState<number | null>(null);
  const [chatFailure, setChatFailure] = useState<EmberChatFailure | null>(null);
  const [blockedRequest, setBlockedRequest] = useState<string | null>(null);
  const [maxTokens, setMaxTokens] = useState(2048);
  const [accept, setAccept] = useState(false);
  const lastCreditRefusedRequest = useRef<string | null>(null);
  const autoRetryRequest = useRef<string | null>(null);
  const [topupReceipt, setTopupReceipt] = useState("");
  const [topupStatus, setTopupStatus] = useState("");

  useEffect(() => {
    document.title = "Ember · Мастерская";
    const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (favicon) { favicon.href = "/ember-icon.svg"; favicon.type = "image/svg+xml"; }
  }, []);

  async function call(route: string, body?: unknown) {
    const headers = { ...await ownerHeaders(), ...(body ? { "content-type": "application/json" } : {}) };
    const res = await fetch(`${apiBase}/api/workshop/ember/${route}`, {
      method: body ? "POST" : "GET",
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(body ? 255000 : 115000),
    });
    const data = await res.json();
    if (res.status === 401 || res.status === 403) throw new OwnerLoginRequired();
    if (res.status === 404 && (route === "models" || route === "balance" || route === "finances")) throw new Error("Новый маршрут Ember ещё не загружен работающим сервером. В Мастерской нажми «Перезапустить SnarkRoute», затем обнови страницу.");
    if (!res.ok) throw new Error(data.error || data.errorText || `Ember: HTTP ${res.status}`);
    return data;
  }

  async function refreshModels() {
    // React StrictMode invokes mount effects twice. Never race two calls against
    // the server's single-operation WSL guard or overwrite a valid result with 409.
    if (modelsRequest.current) return modelsRequest.current;
    setModelsLoading(true);
    setModelsError("");
    const request = (async () => {
      try {
        const result = await call("models") as { models: Model[] };
        const list = Array.isArray(result.models) ? result.models : [];
        setModels(list);
        setModel(previous => list.some(item => item.id === previous) ? previous : (list[0]?.id ?? ""));
        setOwnerLoginNeeded(false);
        setNotice(list.length ? "" : "Сеть сейчас не предлагает доступных моделей.");
      } catch (e) {
        if (e instanceof OwnerLoginRequired) {
          setOwnerLoginNeeded(true);
          setModelsError("Войди как владелец Мастерской, чтобы получить список моделей Ember.");
        } else {
          setModelsError("Не удалось загрузить модели: " + String(e));
        }
        setModels([]);
        setModel("");
      } finally {
        setModelsLoading(false);
      }
    })();
    modelsRequest.current = request;
    try { await request; } finally { if (modelsRequest.current === request) modelsRequest.current = null; }
  }

  useEffect(() => {
    void refreshModels();
    const onOwnerChange = () => { void refreshModels(); };
    window.addEventListener("snarkroute:agent-ops-changed", onOwnerChange);
    return () => window.removeEventListener("snarkroute:agent-ops-changed", onOwnerChange);
  }, [apiBase]);

  async function refreshFinances() {
    if(financeRequest.current) return financeRequest.current;
    setFinanceBusy(true);setFinanceError("");
    const request=(async()=>{
      try {
        const response=await call("finances") as FinanceSnapshot;
        setFinances(response);
      } catch(e) {
        setFinanceError("Не удалось получить свежие данные блокчейна: "+String(e));
      } finally {setFinanceBusy(false);}
    })();
    financeRequest.current=request;
    try {await request;} finally {if(financeRequest.current===request)financeRequest.current=null;}
  }

  async function loginOwner() {
    setModelsError("");
    try {
      await requestOwnerLogin();
      setNotice("Открыта авторизованная вкладка Мастерской. После входа вернись сюда: модели обновятся.");
    } catch (e) {
      setModelsError("Не удалось открыть вход владельца: " + String(e));
    }
  }

  async function refresh() {
    setBusy(true); setError(""); setNotice("");
    try { setStatus(await call("status") as NodeStatus); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  const responseView = parseEmberResponse(response);
  const outputUsed = responseView.usage?.outputTokens ?? null;
  const outputRemaining = remainingOutputTokens(responseLimit, outputUsed);
  const outputCapReached = outputRemaining === 0 && responseLimit !== null;
  const requestSignature = JSON.stringify([model, prompt, maxTokens]);
  const repeatBlocked = blockedRequest === requestSignature;

  async function chat() {
    // Never automatically resend a request with an unknown outcome.
    if (!accept || !prompt.trim() || !model || busy || repeatBlocked ||
        !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096) return;
    const attemptedSignature = requestSignature;
    lastCreditRefusedRequest.current = null;
    setBusy(true); setError(""); setNotice(""); setResponse(""); setResponseLimit(null); setChatFailure(null);
    try {
      const r = await call("chat", { prompt, maxTokens, model, confirm: CONFIRM_PUBLIC });
      setResponse(String(r.text || "Ответа нет"));
      setResponseLimit(maxTokens);
      setBlockedRequest(null);
    } catch (e) {
      const status = classifyEmberChatFailure(e, e instanceof OwnerLoginRequired);
      lastCreditRefusedRequest.current = status.kind === "insufficient_credit" ? attemptedSignature : null;
      if (status.kind === "login") setOwnerLoginNeeded(true);
      if (status.kind === "unknown") setBlockedRequest(attemptedSignature);
      const lastCredit=gatewayCreditFromError(e);
      if(lastCredit){ setSiteObservation(lastCredit); try{localStorage.setItem(SITE_OBSERVATION_KEY,JSON.stringify(lastCredit));}catch{/* no persistent storage */} }
      setChatFailure(status);
    } finally { setBusy(false); }
  }

  // Retry once only after a confirmed pre-charge rejection and successful top-up.
  // An uncertain outcome is never retried automatically.
  useEffect(() => {
    const signature = autoRetryRequest.current;
    if (!signature || mode !== "chat" || busy) return;
    autoRetryRequest.current = null;
    if (signature === requestSignature && accept) void chat();
  }, [mode, busy, requestSignature, accept]);

  function acknowledgeUnknownOutcome() {
    if (!chatFailure || chatFailure.kind !== "unknown" || !repeatBlocked) return;
    const approved = window.confirm(
      "Предыдущий запрос мог выполниться и списать тестовые Spark. Подтвердить разрешение отправить НОВЫЙ запрос с тем же текстом? Повтор может привести к ещё одному списанию. Ничего не будет отправлено, пока ты снова не нажмёшь кнопку отправки."
    );
    if (!approved) return;
    setBlockedRequest(null);
    setChatFailure(null);
    setNotice("Риск повторного списания принят. Запрос ещё не отправлен. Нажми «Отправить тестовый запрос», если хочешь попробовать снова.");
  }

  async function setup(action: "init" | "faucet" | "fund" | "topup") {
    const resumeRejectedRequest = action === "topup" && canResumeAfterTopup(chatFailure, lastCreditRefusedRequest.current, requestSignature, accept);
    const negativeCreditObserved = !!siteObservation && siteObservation.available < 0;
    const confirmation = action === "topup" && negativeCreditObserved
      ? "Последний отказ Ember показал отрицательный доступный кредит шлюза. Перевод ещё 1000 тестовых sub может не решить проблему. Операции шлюза не сверены. Всё равно выполнить новый перевод? Автоматически повторять запрос не буду."
      : action === "topup"
      ? resumeRejectedRequest
        ? "Перевести 1000 тестовых sub в кредит шлюза и один раз повторить предыдущий запрос? Шлюз подтвердил, что предыдущий запрос был отклонён до списания. При неизвестном результате перевода повтор будет остановлен."
        : "Перевести 1000 тестовых sub в кредит шлюза Ember? Это тестовые единицы, залог ноды не затрагивается. При неизвестном результате перевода повтор не выполняется."
      : "Выполнить действие с отдельным тестовым счётом Ember? Настоящие деньги и залог ноды не используются.";
    if (busy || !window.confirm(confirmation)) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const r = await call(action, { confirm: SETUP[action] });
      if (action === "topup") {
        setFinances(null); // a transfer changes the on-chain client wallet
        setSiteObservation(null); // last site credit is stale after transfer
        try{localStorage.removeItem(SITE_OBSERVATION_KEY);}catch{/* storage disabled */}
        setChatFailure(null);
        setTopupReceipt(String(r.text || ""));
        setTopupStatus("1000 тестовых sub переведены. Зачисление на шлюзе может занять немного времени.");
        if (resumeRejectedRequest) {
          autoRetryRequest.current = requestSignature;
          setMode("chat");
          setNotice("Пополнение прошло. Повторяю один раз запрос, ранее отклонённый без списания.");
        } else {
          setNotice("");
          setMode("setup");
        }
      } else {
        setNotice(String(r.text || "Операция завершена"));
      }
    } catch (e) {
      setError(String(e) + ". Если результат перевода неизвестен, не повторяй его без проверки блокчейна.");
    } finally { setBusy(false); }
  }

  return <main className="launcherPage emberWorkspace">
    <header className="emberWorkspaceHeader">
      <button type="button" className="emberBack" onClick={() => { location.href = "/"; }}><ArrowLeft size={18} /> Мастерская</button>
      <div className="emberIdentity">
        <img src="/ember-icon.svg" alt="" />
        <div>
          <span className="emberEyebrow"><Flame size={14} /> ДЕЦЕНТРАЛИЗОВАННЫЙ ИНФЕРЕНС · TESTNET</span>
          <h1>Ember</h1>
          <p>Твоя нода, наблюдение за сетью и отдельный тестовый клиент.</p>
        </div>
      </div>
    </header>
    <div className="emberPageTabs" role="tablist" aria-label="Режим Ember">
      {([
        ["chat", "Чат с моделью"],
        ["node", "Моя нода"],
        ["setup", "Финансы"],
      ] as const).map(([id, label]) => <button key={id} type="button" role="tab"
        aria-selected={mode === id} onClick={() => { setMode(id); setError(""); if (id === "setup") void refreshFinances(); if (id === "node" && !busy && !financeBusy && !modelsLoading) void refresh(); }}>
        {label}
      </button>)}
    </div>
    <div className="emberPageBody">
      {mode === "chat" && <section className="emberPagePanel">
        <div className="emberPanelTitle">
          <div><h2>Проверить модель</h2><p>Список моделей загружается из действующей сети Ember, а не из старой конфигурации.</p></div>
          <button type="button" className="emberRefresh" disabled={busy || modelsLoading} onClick={() => void refreshModels()}>
            <RefreshCw size={16} /> {modelsLoading ? "Обновление…" : "Обновить модели"}
          </button>
        </div>
        <label className="emberField">Модель
          <select disabled={busy || modelsLoading || !models.length} value={model} onChange={e => { setModel(e.target.value); setChatFailure(null); }}>
            {!models.length && <option value="">{modelsLoading ? "Получаю модели…" : ownerLoginNeeded ? "Нужен вход владельца" : modelsError ? "Ошибка загрузки моделей" : "Доступных моделей нет"}</option>}
            {models.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        {modelsError && <div className="emberModelProblem" role="alert">
          <span>{modelsError}</span>
          {ownerLoginNeeded && <button type="button" className="emberRefresh" onClick={() => void loginOwner()}>Войти как владелец</button>}
        </div>}
        <label className="emberField">Текст запроса
          <textarea rows={7} maxLength={3000} disabled={busy} value={prompt}
            placeholder="Придумай необычный сюжет для короткого фантастического фильма…"
            onChange={e => { setPrompt(e.target.value); setChatFailure(null); }} />
        </label>
        <label className="emberField emberTokenLimit">Максимум токенов ответа
          <input type="number" min={1} max={4096} value={maxTokens} disabled={busy}
            onChange={e => { setMaxTokens(Number(e.target.value)); setChatFailure(null); }} />
        </label>
        <p className="emberLimitHelp">Лимит одного ответа, включая рассуждения. По умолчанию 2048, максимум 4096. Это верхняя граница генерации, а не обязательный расход: шлюз может резервировать средства по лимиту. Фактический расход отображается после ответа.</p>
        <div className="emberWalletLine">
          <div><strong>Spark и расходы</strong><small>{finances
            ? `Кошелёк: ${finances.consumer.balance.toLocaleString("ru-RU")} sub · нода: ${finances.node.balance.toLocaleString("ru-RU")} sub · кредит шлюза: ${siteObservation ? "последнее наблюдение " + siteObservation.available + " sub" : "недоступен для прямой проверки"}`
            : "Кошелёк, кредит шлюза и залог ноды учитываются раздельно"}</small></div>
          <button type="button" className="emberRefresh" disabled={busy} onClick={() => {setMode("setup");void refreshFinances();}}>
            Финансы и переводы
          </button>
        </div>
        <label className="emberConsent"><input type="checkbox" checked={accept} onChange={e => setAccept(e.target.checked)} />
          <span>Понимаю, что запрос может быть виден другим узлам. Не отправляю личные файлы, секреты и заказные материалы.</span>
        </label>
        <button className="emberPrimary" type="button" onClick={() => void chat()} disabled={busy || !accept || !prompt.trim() || !model || modelsLoading || repeatBlocked || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096}>
          {busy ? <LoaderCircle className="spin" size={18} /> : <Send size={18} />}
          {busy ? "Запрос отправлен…" : "Отправить тестовый запрос"}
        </button>
        {chatFailure && <div className={`emberChatStatus emberChatStatus--${chatFailure.kind}`} role="alert" aria-live="assertive">
          <strong className="emberChatStatusTitle">{chatFailure.title}</strong>
          <p>{chatFailure.description}</p>
          <div className="emberChatStatusFacts">
            <span>Списание: <b>{chatFailure.chargeStatus}</b></span>
            <span>Повтор: <b>{chatFailure.canRetry ? "Разрешён вручную" : chatFailure.kind === "unknown" ? "Только после подтверждения риска" : chatFailure.kind === "not_sent" ? "Выбери доступную модель" : chatFailure.kind === "invalid_request" ? "После исправления параметров" : chatFailure.kind === "insufficient_credit" ? "После проверки и пополнения" : chatFailure.kind === "gateway_deficit" ? "После сверки шлюза" : "Требуется авторизация"}</b></span>
          </div>
          {chatFailure.canRetry && <button className="emberRefresh" type="button"
            disabled={busy || !accept || repeatBlocked} onClick={() => void chat()}>
            <RefreshCw size={16} /> Попробовать снова
          </button>}
          {chatFailure.kind === "login" && <button type="button" className="emberRefresh" onClick={() => void loginOwner()}>Войти как владелец</button>}
          {chatFailure.kind === "not_sent" && <button type="button" className="emberRefresh" onClick={() => void refreshModels()}><RefreshCw size={16} /> Обновить список моделей</button>}
          {chatFailure.kind === "insufficient_credit" && <div className="emberUnknownActions">
            <button type="button" className="emberRefresh" disabled={busy} onClick={() => void setup("topup")}>{canResumeAfterTopup(chatFailure, lastCreditRefusedRequest.current, requestSignature, accept) ? "Пополнить 1000 sub и повторить запрос" : "Пополнить кредит шлюза на 1000 sub"}</button>
            <button type="button" className="emberRefresh" disabled={busy} onClick={() => {setMode("setup");void refreshFinances();}}>Открыть финансы</button>
            <small>Это два разных остатка: кредит шлюза и Spark в кошельке. Автоматической отправки запроса после пополнения не будет.</small>
          </div>}
          {chatFailure.kind === "gateway_deficit" && <div className="emberUnknownActions">
            <button type="button" className="emberRefresh" onClick={() => { setMode("setup"); void refreshFinances(); }}>Посмотреть кошельки и предоплату</button>
            <small>Отрицательный кредит сообщил шлюз. Повторная отправка и автоматическое пополнение не помогут установить причину.</small>
          </div>}
          {chatFailure.kind === "unknown" && repeatBlocked && <div className="emberUnknownActions">
            <button type="button" className="emberRefresh" onClick={() => { setMode("setup"); void refreshFinances(); }}>Проверить финансы</button>
            <button type="button" className="emberRiskButton" disabled={busy} onClick={acknowledgeUnknownOutcome}>Разрешить новый запрос с риском списания</button>
          </div>}
          {chatFailure.kind === "unknown" && <p className="emberFailureDetail">Причина: {chatFailure.technicalDetails}</p>}
          {chatFailure.kind === "unknown" && <p className="emberFailureNote">Баланс кошелька не показывает, списал ли шлюз средства с уже пополненного счёта запросов. Для точной проверки нужен идентификатор запроса.</p>}
          <details><summary>Технические подробности</summary><pre>{chatFailure.technicalDetails}</pre></details>
        </div>}
        {response && <div className="emberResponse">
          <strong>Ответ модели</strong>
          <div className="emberAnswer">{responseView.answer || (responseView.thinkingUnclosed ? "Итогового ответа нет: модель не успела закончить рассуждения." : "Модель не вернула текстового ответа")}</div>
          {(responseView.thinkingUnclosed || outputCapReached) && <p className="emberTruncated" role="status">{responseView.thinkingUnclosed ? "Рассуждения оборвались, блок <think> остался незакрытым. Вероятно, лимит токенов оказался слишком мал." : "Достигнут лимит токенов ответа. Текст мог оборваться."} Попробуй увеличить лимит и отправить новый запрос, если нужен полный ответ.</p>}
          {responseView.thinking && <details className="emberThinking">
            <summary>Рассуждения модели · раскрыть спойлер</summary>
            <pre>{responseView.thinking}</pre>
          </details>}
          <div className="emberUsageBlock">
            <strong>Токены этого запроса</strong>
            {responseView.usage ? <div className="emberUsageStats">
              <span><small>Входные</small><b>{responseView.usage.inputTokens ?? "—"}</b></span>
              <span><small>Выходные</small><b>{responseView.usage.outputTokens ?? "—"}</b></span>
              <span><small>Всего обработано</small><b>{responseView.usage.totalTokens ?? "—"}</b></span>
              <span className={outputCapReached ? "emberTokenExhausted" : ""}><small>Осталось для ответа</small><b>{outputRemaining ?? "—"}</b></span>
              {responseView.usage.reasoningTokens !== null && <span><small>Рассуждения</small><b>{responseView.usage.reasoningTokens}</b></span>}
            </div> : <p className="emberUsageMissing">Сеть ещё не предоставила статистику токенов. Максимум токенов выше не равен фактическому расходу.</p>}
            {responseView.usage?.feeSub !== null && responseView.usage?.feeSub !== undefined &&
              <p className="emberUsageMissing">Расчёт за запрос: {responseView.usage.feeSub} тестовых субединиц Spark. Это не токены модели.</p>}
          </div>
          {responseView.settlementState && <p className="emberReceiptState">Расчёт в сети: <b>{responseView.settlementState === "settled" ? "завершён" : responseView.settlementState === "pending" ? "ожидает подтверждения" : responseView.settlementState}</b></p>}
          {responseView.receiptRaw && <details className="emberReceipt"><summary>Квитанция · технические данные</summary><pre>{responseView.receiptRaw}</pre></details>}
        </div>}
      </section>}
      {mode === "node" && <section className="emberPagePanel">
        <div className="emberPanelTitle"><div><h2>Состояние ноды</h2><p>Статус Ubuntu, соединение с сетью и журнал наблюдений.</p></div>
          <button className="emberRefresh" type="button" disabled={busy} onClick={() => void refresh()}><RefreshCw size={16} /> {busy ? "Проверка…" : "Проверить"}</button>
        </div>
        <p className="emberHint">Проверка соединения с Ember и состояния Ubuntu.</p>
        {status && <div className="emberNodeStats">
          <div><small>Служба</small><strong>{status.node.active ? "Работает" : "Остановлена"}</strong></div>
          <div><small>Сеть</small><strong>{status.node.ready ? "READY" : "Не готова"}</strong></div>
          <div><small>Клиент</small><strong>{status.client.installed ? "Установлен" : "Недоступен"}</strong></div>
          <small>Проверено: {new Date(status.snapshotAt).toLocaleString("ru-RU")}</small>
          <details><summary>Отчёт наблюдателя</summary><pre>{status.observation || "Отчёт недоступен"}</pre></details>
          <details><summary>Диагностика клиента</summary><pre>{status.client.diagnostic}</pre></details>
        </div>}
      </section>}
      {mode === "setup" && <section className="emberPagePanel">
        <div className="emberPanelTitle">
          <div><h2>Финансы Ember</h2><p>Три разных места учёта одного тестового Spark. Это не три твоих платных подписки.</p></div>
          <button type="button" className="emberRefresh" disabled={financeBusy || busy} onClick={() => void refreshFinances()}>
            <RefreshCw size={16} /> {financeBusy ? "Читаю блокчейн…" : "Обновить данные"}
          </button>
        </div>
        <div className="emberFinanceFlow">
          <div className="emberFinanceCard">
            <small>1. Кошелёк для запросов</small>
            <strong>{finances ? finances.consumer.balance.toLocaleString("ru-RU") : "—"} <span>sub</span></strong>
            <p>Твои свободные Spark в блокчейне. Из этого кошелька пополняется кредит шлюза.</p>
            {finances && <small>Адрес: {finances.consumer.address_prefix}… · залог {finances.consumer.stake.toLocaleString("ru-RU")} sub</small>}
          </div>
          <div className="emberFinanceArrow" aria-label="Перевод из кошелька в кредит шлюза">
            <span>Перевод по твоему подтверждению</span><span aria-hidden="true">↓</span>
          </div>
          <div className="emberFinanceCard">
            <small>2. Предоплата шлюза</small>
            <strong>{siteObservation ? siteObservation.available.toLocaleString("ru-RU") : "Неизвестно"} <span>{siteObservation ? "sub · ранее" : ""}</span></strong>
            <p>Отдельный кредит у оператора шлюза, откуда резервируется стоимость запросов. Это не второй личный кошелёк.</p>
            {siteObservation
              ? <small>Последнее наблюдение по ответу шлюза: {new Date(siteObservation.observedAt).toLocaleString("ru-RU")}, доступно {siteObservation.available} sub при требовании {siteObservation.required} sub. Не текущий баланс.</small>
              : <small>Команда Ember get_balance показывает только блокчейн, не кредит шлюза. При следующем отказе из-за нехватки средств здесь появится последнее сообщённое шлюзом значение.</small>}
            {siteObservation && siteObservation.available < 0 && <p className="emberHint">Шлюз сообщил отрицательный доступный кредит: {siteObservation.available.toLocaleString("ru-RU")} sub. Это не долг в твоём блокчейн-кошельке. Перед следующим пополнением стоит сверить перевод и расчёты у оператора Ember.</p>}
          </div>
          <div className="emberFinanceTransfer">
            <div>
              <strong>Пополнить кредит шлюза</strong>
              <p>1000 sub = 0,001 Spark из кошелька №1 на счёт шлюза №2. Только тестовые единицы, без реальных платежей.</p>
            </div>
            <button type="button" className="emberPrimary" disabled={busy || financeBusy || (finances !== null && finances.consumer.balance < 1000)}
              onClick={() => void setup("topup")}>Перевести 1000 sub</button>
          </div>
          <div className="emberFinanceSeparation" aria-label="Отдельная идентичность вычислителя">
            <span>Отдельный адрес: вычислительная нода не участвует в пополнении запросов</span>
          </div>
          <div className="emberFinanceCard emberFinanceNode">
            <small>3. Кошелёк вычислительной ноды</small>
            <strong>{finances ? finances.node.balance.toLocaleString("ru-RU") : "—"} <span>sub свободно</span></strong>
            <div className="emberFinanceStake">
              <span>В залоге</span><b>{finances ? finances.node.stake.toLocaleString("ru-RU") : "—"} sub</b>
            </div>
            <p>Отдельный публичный адрес для исполнения и аудита. Залог не используется для твоих запросов к моделям.</p>
            {finances && <small>Адрес: {finances.node.address_prefix}…</small>}
          </div>
        </div>
        {topupStatus && <div className="emberNote" role="status">{topupStatus}<div><button type="button" className="emberRefresh" onClick={() => setMode("chat")}>Перейти к чату</button></div>{topupReceipt && <details><summary>Квитанция транзакции</summary><pre>{topupReceipt}</pre></details>}</div>}
        {finances && <small className="emberFinanceStamp">Снимок двух кошельков из блокчейна: {new Date(finances.snapshotAt).toLocaleString("ru-RU")}. Данные шлюза напрямую не проверяются.</small>}
        {financeError && <div className="emberAlert" role="alert">{financeError}</div>}
        <p className="emberHint">Это тестовая сеть. 1 Spark = 1 000 000 sub, единицы не имеют денежной стоимости. Операции с кредитом шлюза требуют отдельного подтверждения. Проверенного способа вернуть неиспользованную предоплату в личный кошелёк пока нет.</p>
        <details className="emberFinanceAdvanced">
          <summary>Первоначальная настройка (уже выполнена)</summary>
          <p>Эти одноразовые шаги ранее выполнены. Не запускай их повторно, если специально не восстанавливаешь отдельный клиент.</p>
          <div className="emberSetupActions">
            <button type="button" disabled={busy} onClick={() => void setup("init")}>Создать или проверить клиентский ключ</button>
            <button type="button" disabled={true}>Тестовый faucet уже использован</button>
            <button type="button" disabled={true}>Первоначальный перевод уже выполнен</button>
          </div>
        </details>
      </section>}
      {error && <div className="emberAlert" role="alert">{error}</div>}
      {notice && <div className="emberNote" role="status">{notice}</div>}
    </div>
  </main>;
}
