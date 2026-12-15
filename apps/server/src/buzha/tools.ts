import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readFile, realpath, mkdir, writeFile, stat, readdir } from "node:fs/promises";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, dirname, join } from "node:path";
import { localServiceHome, localServicePort } from "../services/local-service-endpoints";
import { buzhaHome, buzhaMemory } from "./memory";
import type { AgentTask, TaskCheck, CheckResult } from "../agent-ops/types";
import { smsGateway } from "../services/sms-gateway";
import { agentOpsDataDirectory } from "../agent-ops/ledger-instance";
import { readBrowserInbox } from "./channel-tools";
import { createBuzhaGmailApi } from "./gmail-api";
import { createPartnerOutreach, OUTREACH_TOOLS, sharedPartnerOutreach } from "./partner-outreach";
import { createWebReader, READER_TOOLS } from "./web-reader";

const BRIDGE_READ_TOOLS = ["bridge_status", "bridge_capabilities", "browser_sessions", "browser_tabs", "browser_snapshot", "browser_find", "browser_observe_url", "browser_prepare_action", "browser_wait"];
export const BUZHA_READ_TOOLS = [...BRIDGE_READ_TOOLS,"material_read", "mail_inbox", "mail_thread", "mail_sent", "telegram_inbox", "sms_status", "sms_inbox", "sms_sent"];
/** Owner, 10.11.2026: «С телеграммом пока останови». Telegram stays paused (no browser reads, no inbound tasks)
 * until BUZHA_TELEGRAM_ENABLED=1 is set in the server's .env. Her Telegram has not had its first sign-in yet. */
export const buzhaTelegramPaused = (env: NodeJS.ProcessEnv = process.env) => env.BUZHA_TELEGRAM_ENABLED !== "1";
export const BUZHA_ACTION_TOOLS = ["browser_navigate", "browser_tab_action", "browser_fill", "browser_click", "browser_upload"];
export const BUZHA_TOOLS = [...BUZHA_READ_TOOLS, ...BUZHA_ACTION_TOOLS, "mail_reply", "material_list", "memory_read", "workspace_read", "workspace_write", "delegate", "sms_reply"];
type ToolEffect = (task: AgentTask, key: string, phase: "begin" | "reconcile" | "refused", tool: string, reason?: string) => Promise<{ execute: boolean; state: string; result?: unknown }>;
const admissionRefusals = ["Browser action not dispatched", "Protected form or unaccepted legal consent requires the owner directly", "Credentials, verification and payment fields require the owner directly", "Payment, security, legal, identity and account deletion actions require the owner directly", "Sensitive browser action requires an owner-issued one-use approval"];
/** Tools the task may actually call: its fixed toolset narrowed by every tool_scope check of the owner's contract. */
export function scopedTools(task: AgentTask): string[] {
  const scopes = (task.spec.checks ?? []).filter((check): check is Extract<TaskCheck, { type: "tool_scope" }> => check.type === "tool_scope").map(check => check.allowed);
  return (task.spec.tools ?? []).filter(tool => scopes.every(allowed => allowed.includes(tool)));
}
function stable(value: unknown): unknown { return Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k,v]) => [k,stable(v)])) : value; }

export const buzhaObserverFile = () => join(buzhaHome(), "data", "snarkroute-observer-tabs.json");

/**
 * Buzha talks to SnarkBridge through its loopback-only local listener: there the bridge grants her
 * access level 3 (owner decision 03.11.2026). The tunnel listener caps the same client at level 2,
 * so the old port is only a fallback for a bridge that has no local listener yet.
 */
export function buzhaBridgeUrl(port: (name: "snarkbridge_local" | "snarkbridge_mcp") => number = localServicePort): string {
  let chosen: number;
  try { chosen = port("snarkbridge_local"); } catch { chosen = port("snarkbridge_mcp"); }
  return `http://127.0.0.1:${chosen}/mcp`;
}

/** The server's one way to SnarkBridge; callers keep their own short list of tools, the bridge keeps the permissions. */
export async function connectSnarkBridge(initiator: string): Promise<Client> {
  const root = localServiceHome("snarkbridge"); if (!root) throw new Error("SnarkBridge не зарегистрирован.");
  const token = (await readFile(join(root, ".client-auth", "tunnel-bearer"), "utf8")).trim();
  const authorization = /^Bearer /i.test(token) ? token : `Bearer ${token}`;
  const client = new Client({ name: initiator, version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(buzhaBridgeUrl()), { requestInit: { headers: { authorization, "x-snarkbridge-initiator": initiator } } }));
  return client;
}

export async function callSnarkBridge(client: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 45000 });
  const blocks = Array.isArray(result.content) ? result.content as Array<{ type: string; text?: string }> : [];
  if (result.isError) throw new Error(blocks.filter(c => c.type === "text").map(c => c.text).join("\n") || "SnarkBridge отклонил действие.");
  const structured = result.structuredContent as any;
  if (structured) return Object.keys(structured).length === 1 && "result" in structured ? structured.result : structured;
  const raw = blocks.filter(c => c.type === "text").map(c => c.text).join("\n");
  try { return JSON.parse(raw); } catch { throw new Error("SnarkBridge вернул неподтверждённый результат инструмента."); }
}

/** Tool exposure is not a second permission policy: the existing authenticated
 * SnarkBridge authority evaluates every routine or protected browser action. */
export class BuzhaTools {
  private client?: Promise<Client>;
  private readonly gmail: ReturnType<typeof createBuzhaGmailApi>;
  // One observer tab per site. With observerFile (the server, scripts) it is persisted, so restarts and one-off
  // runs reuse it instead of opening more tabs; without it (tests) it lives in memory.
  private observerMemory: Record<string, string> = {};
  private observerTabs = {
    read: (): Record<string, string> => { if (!this.deps.observerFile) return this.observerMemory; try { return JSON.parse(readFileSync(this.deps.observerFile, "utf8")); } catch { return {}; } },
    write: (all: Record<string, string>) => { if (!this.deps.observerFile) { this.observerMemory = all; return; } mkdirSync(dirname(this.deps.observerFile), { recursive: true }); writeFileSync(this.deps.observerFile, JSON.stringify(all, null, 1)); },
    get: (origin: string): string | undefined => this.observerTabs.read()[origin],
    set: (origin: string, tab: string) => this.observerTabs.write({ ...this.observerTabs.read(), [origin]: tab }),
    delete: (origin: string) => { const all = { ...this.observerTabs.read() }; delete all[origin]; this.observerTabs.write(all); }
  };
  constructor(private readonly deps: { bridge?: (name: string, args: Record<string, unknown>) => Promise<unknown>; memory?: typeof buzhaMemory; delegate?: (task: AgentTask, args: Record<string, unknown>) => Promise<unknown>; effect?: ToolEffect; observerFile?: string; smsInbox?: (options: { since?: string; sender?: string; limit?: number }) => Promise<unknown>; smsStatus?: () => Promise<unknown>; smsSent?: (options: { messageId?: string; limit?: number }) => Promise<unknown>; smsReply?: (messageId: string, text: string) => Promise<{ accepted: boolean; requestId: string }>; gmail?: ReturnType<typeof createBuzhaGmailApi>; outreach?: ReturnType<typeof createPartnerOutreach>; web?: ReturnType<typeof createWebReader> } = {}) { this.gmail = deps.gmail ?? createBuzhaGmailApi(); }
  private outreachApi?: ReturnType<typeof createPartnerOutreach>;
  private get outreach() { return this.deps.outreach ?? (this.outreachApi ??= sharedPartnerOutreach()); }
  private webApi?: ReturnType<typeof createWebReader>;
  private get web() { return this.deps.web ?? (this.webApi ??= createWebReader()); }
  private async bridge(name: string, args: Record<string, unknown>): Promise<any> {
    if (![...BRIDGE_READ_TOOLS, ...BUZHA_ACTION_TOOLS].includes(name)) throw new Error("Транспорт инструмента не подключён.");
    if (this.deps.bridge) return this.deps.bridge(name, args);
    this.client ??= connectSnarkBridge("SnarkRoute-Buzha").catch(error => { this.client = undefined; throw error; });
    return callSnarkBridge(await this.client, name, args);
  }
  private async observeUrl(args: Record<string, unknown>): Promise<any> {
    if (typeof args.url !== "string" || args.url.length > 2000) throw new Error("Нужен URL для независимого чтения.");
    const url = new URL(args.url); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error("Только обычный HTTP(S) URL без учётных данных.");
    const subject=args.openSentSubject;
    if(subject!==undefined && (typeof subject!=="string"||!subject.trim()||subject.length>250||url.origin!=="https://mail.google.com"||!/^\/mail\/u\/\d+\/$/.test(url.pathname)||url.hash!=="#sent")) throw new Error("Чтение существующего письма доступно только из Отправленных рабочего Gmail с точной темой.");
    let tabId: string | undefined = this.observerTabs.get(url.origin);
    if(tabId) {
      try { const navigation=await this.bridge("browser_navigate",{tab_id:tabId,url:url.href,session_id:"default"}); if(!navigation?.action) throw new Error("Неподтверждённая навигация наблюдателя."); }
      catch {
        // The remembered observer tab may be gone (closed window, reconnected extension). Reloading our own read-only
        // tab has no outside effect, so any failure here means "open a fresh observer tab", never "give up": on
        // 11.11.2026 one stale tab id refused every independent read of fl.ru until the server was restarted.
        this.observerTabs.delete(url.origin); tabId=undefined; }
    }
    if (!tabId) {
      // The marker keeps the bridge from handing a caller's working tab to the observer (it reloads its tab).
      const marked = new URL(url.href); marked.searchParams.set("snarkroute_observer", "1");
      const created = await this.bridge("browser_tab_action", { action: "create", session_id: "default", url: marked.href }); tabId = String(created?.tab_id ?? ""); if (!/^\d+$/.test(tabId)) throw new Error("SnarkBridge не подтвердил вкладку независимого чтения."); this.observerTabs.set(url.origin, tabId);
    }
    const readReady=async()=>{let observed:any,lastError:unknown;
    // tab_info can briefly see an empty URL while Chrome commits a new
    // document. Retry only bounded READS, never click/fill/upload/send.
    for(let n=0;n<7;n++) {
      try { observed=await this.bridge("browser_snapshot",{session_id:"default",tab_id:tabId,max_chars:16000,element_limit:100}); if(observed?.readyState!=="loading") break; }
      catch(error) { if (/operation_refused_or_unknown/i.test(String(error))) throw error;
        if(!/tab_changed|page_changed|Invalid URL/i.test(String(error))) throw error; lastError=error; }
      await new Promise(resolve=>setTimeout(resolve,Math.min(100*(n+1),500)));
    }
    if(!observed && lastError) throw lastError;
    if (!observed || observed.readyState === "loading" || typeof observed.text !== "string" || !observed.url) throw new Error("Независимая загрузка не дала готовой наблюдаемой страницы.");
    return observed;};
    const samePath=(value:any)=>{try{const actual=new URL(value.url);return actual.origin===url.origin&&actual.pathname.replace(/\/$/,"")===url.pathname.replace(/\/$/,"");}catch{return false;}};
    let observed=await readReady();
    // A reused observer tab can still show its previous, already "complete" document right after browser_navigate:
    // on 13.11.2026 FL.ru step 2 was failed with the new work's own page (/portfolio/8114460/) read in place of the
    // public portfolio. Only READS repeat here, bounded; a page that really differs still fails below.
    for(let n=0;n<10&&!samePath(observed);n++){await new Promise(resolve=>setTimeout(resolve,300));observed=await readReady();}
    const assertPage=(value:any,hash:string)=>{const actual=new URL(value.url);if(actual.origin!==url.origin||actual.pathname.replace(/\/$/,"")!==url.pathname.replace(/\/$/,"")) throw new Error(`Загрузка перешла на другую страницу: ${actual.origin}${actual.pathname}; нужный результат не подтверждён.`);if(hash && actual.hash!==hash) throw new Error("Снимок не подтверждает навигационный фрагмент запрошенной страницы. Нужна загруженная версия расширения, сохраняющая безопасный URL сообщения; постоянная ссылка не доказана.");};
    assertPage(observed,url.hash);
    if(typeof subject==="string") {
      // Read navigation in our freshly reloaded Sent observer only. The
      // unique visible message link is obtained from the real DOM; no
      // compose/send controls, hidden state or supplied scripts are used.
      let links:any[]=[];
      // Gmail's document can be complete before the Sent list is hydrated.
      // Retry only the read lookup; never retry its eventual click.
      for(let n=0;n<7;n++){const found=await this.bridge("browser_find",{session_id:"default",tab_id:tabId,query:subject,role:"link",limit:20});links=found?.matches?.filter((e:any)=>e.role==="link"&&typeof e.selector==="string"&&String(e.label).toLocaleLowerCase().includes(subject.toLocaleLowerCase()))??[];if(links.length)break;await new Promise(r=>setTimeout(r,500));}
      if(links.length!==1) throw new Error("В Отправленных не найдена ровно одна видимая ссылка сообщения с этой темой; чтение остановлено без нажатия.");
      const click=await this.bridge("browser_click",{session_id:"default",tab_id:tabId,selector:links[0].selector});if(click?.action!=="clicked")throw new Error("Открытие существующего письма не подтверждено; повтор клика не выполнялся.");
      for(let n=0;n<7;n++){observed=await readReady();if(/^#sent\/[A-Za-z0-9_-]{10,100}$/.test(new URL(observed.url).hash)&&observed.text.includes(subject))break;await new Promise(r=>setTimeout(r,200));}
      const messageHash=new URL(observed.url).hash;if(!/^#sent\/[A-Za-z0-9_-]{10,100}$/.test(messageHash)||!observed.text.includes(subject))throw new Error("Постоянный URL открытого отправленного сообщения не подтверждён.");assertPage(observed,messageHash);
      const details=await this.bridge("browser_find",{session_id:"default",tab_id:tabId,query:"подроб",limit:20});
      const buttons=details?.matches?.filter((e:any)=>(e.role==="button"||e.tag==="button")&&typeof e.selector==="string"&&String(e.label).length<100&&/подроб/i.test(e.label))??[];
      if(buttons.length===1){const opened=await this.bridge("browser_click",{session_id:"default",tab_id:tabId,selector:buttons[0].selector});if(opened?.action!=="clicked")throw new Error("Чтение подробностей заголовка не подтверждено; повтор не выполнялся.");observed=await readReady();assertPage(observed,messageHash);}
    }
    return { ...observed, independentReload: true, observedAt: new Date().toISOString(), observerTabId: tabId, source: observed.url, requestedSource:url.href, ...(subject?{openedExistingSentSubject:subject}:{}) };
  }
  async invoke(task: AgentTask, name: string, args: Record<string, unknown>): Promise<any> {
    // Owner-mailbox tools exist only in tasks the server's partner schedule creates (submitTrusted); no other task has them in spec.tools.
    if (task.spec.actor !== "buzha" || task.agentId !== "app:buzha" || ![...BUZHA_TOOLS, ...OUTREACH_TOOLS, ...READER_TOOLS].includes(name) || !task.spec.tools?.includes(name)) throw new Error("Инструмент вне полномочий задачи Бужи.");
    // The contract's declared tool scope is enforced before the call, not only judged after the attempt.
    if (!scopedTools(task).includes(name)) throw new Error(`Инструмент ${name} вне области этого контракта (tool_scope); вызов не выполнялся.`);
    if (name === "bridge_status" || name === "bridge_capabilities") return this.bridge(name, {});
    if (name === "sms_status") return (this.deps.smsStatus ?? (() => smsGateway(agentOpsDataDirectory()).status()))();
    if (name === "mail_inbox") return this.gmail.inbox(typeof args.limit === "number" ? args.limit : undefined);
    if (name === "mail_thread") return this.gmail.thread(String(args.threadId ?? ""));
    if (name === "mail_sent") return this.gmail.sent(String(args.threadId ?? ""));
    if (name === "web_search") return this.web.search(String(args.query ?? ""));
    if (name === "web_read") return this.web.read(String(args.url ?? ""));
    if (name === "outreach_status") return this.outreach.status();
    if (name === "outreach_history") return this.outreach.history(String(args.query ?? ""));
    if (name === "outreach_examples") return this.outreach.examples();
    if (name === "outreach_portfolio") return this.outreach.portfolio();
    if (name === "outreach_send") {
      if (!this.deps.effect) throw new Error("Журнал внешних действий недоступен; письмо не отправлено.");
      let effectKey = "";
      // Who actually wrote the letter, from the running attempt: the tool refuses a weak writer and logs the model.
      const attempt = task.attempts?.at(-1);
      const author = { executor: task.executor ?? attempt?.executor, model: attempt?.model };
      const result = await this.outreach.send({ to: String(args.to ?? ""), subject: String(args.subject ?? ""), text: String(args.text ?? ""), ...(args.from ? { from: String(args.from) } : {}) },
        async key => { effectKey = "gmail:outreach:" + key; return (await this.deps.effect!(task, effectKey, "begin", name)).execute; }, author);
      return { ...result, effectKey };
    }
    if (name === "mail_reply") {
      const threadId = String(args.threadId ?? ""), text = String(args.text ?? "");
      if (!threadId || !text.trim() || text.length > 10000) throw new Error("Для ответа нужен threadId и текст до 10 000 символов.");
      if (!this.deps.effect) throw new Error("Журнал внешних действий недоступен; письмо не отправлено.");
      const key = "gmail:reply:" + createHash("sha256").update(JSON.stringify([threadId, text.trim()])).digest("hex");
      const state = await this.deps.effect(task, key, "begin", name);
      if (!state.execute) throw new Error("Отправка уже зарезервирована; повтор запрещён до независимой проверки Sent.");
      return { ...await this.gmail.reply(threadId, text, key.slice("gmail:reply:".length)), effectKey: key };
    }
    if (name === "telegram_inbox") {
      if (buzhaTelegramPaused()) return { available: false, channel: "telegram", reason: "paused_by_owner", messages: [],
        note: "Telegram Бужи приостановлен владельцем. Не открывай его и не жди ответа оттуда; работай с почтой, SMS и площадками, а в итоге назови Telegram приостановленным." };
      const sessions = await this.bridge("browser_sessions", {});
      if (!sessions?.sessions?.some((session: any) => session.id === "default" && session.profile_directory === "Profile 13" && session.available)) throw new Error("Рабочая сессия Бужи Chrome Profile 13 не подтверждена; другой профиль не используется.");
      return readBrowserInbox("telegram", {
        observe: url => this.observeUrl({ url }),
        find: input => this.bridge("browser_find", { ...input, session_id: "default" }),
        snapshot: tabId => this.bridge("browser_snapshot", { tab_id: tabId, session_id: "default", max_chars: 16000, element_limit: 100 })
      });
    }
    if (name === "sms_reply") {
      // Only a paired owner's number, replying to a real inbox message; never arbitrary recipients or OTPs.
      if (!this.deps.effect) throw new Error("Журнал внешних действий недоступен; SMS не отправлена.");
      if (typeof args.messageId !== "string" || !args.messageId || args.messageId.length > 160 ||
          typeof args.text !== "string" || !args.text.trim() || args.text.length > 320)
        throw new Error("Нужны messageId входящей SMS и текст ответа до 320 символов.");
      const configured = await (this.deps.smsStatus ?? (() => smsGateway(agentOpsDataDirectory()).status()))();
      if (!(configured as any)?.ownerNumberConfigured) throw new Error("Номер владельца не привязан. Привяжи его через owner-only настройки SMSGate.");
      const key = "smsreply:" + createHash("sha256").update(JSON.stringify([args.messageId, args.text])).digest("hex");
      const reservation = await this.deps.effect(task, key, "begin", "sms_reply");
      if (!reservation.execute)
        throw new Error("Повтор SMS запрещён: действие уже зарезервировано или отправлено; проверь исходящее независимо.");
      // Never retry on timeout, unknown delivery or transport failure.
      const sent = await (this.deps.smsReply ?? ((id: string, text: string) => smsGateway(agentOpsDataDirectory()).replyToOwner(id, text)))(args.messageId, args.text);
      return { ...sent, effectKey: key, businessResultVerified: false, next: "Принято шлюзом, но доставка абоненту не доказана; проверь отправленные SMS отдельно." };
    }
    if (name.startsWith("browser_")) {
      if((name==="browser_upload"||name==="browser_prepare_action"&&args.action==="upload")&&
        (typeof args.root!=="string"||!args.root.trim()||typeof args.path!=="string"||!args.path.trim()))throw new Error("Для upload обязательны root и path разрешённого файла. Передай оба аргумента из поручения; подготовка команды ничего не загружает и не расширяет разрешённые папки.");
      const sessions = await this.bridge("browser_sessions", {});
      const selected = sessions?.sessions?.find((s: any) => s.id === "default" && s.profile_directory === "Profile 13");
      if (!selected?.available) throw new Error("Рабочая сессия Бужи Chrome Profile 13 не подтверждена; другой профиль не используется.");
      if (name === "browser_sessions") return sessions;
      if (name === "browser_observe_url") return this.observeUrl(args);
      // The model cannot mint or supply owner grants. Routine authority is the
      // central work policy already installed by the owner, unchanged here.
      const { approval_id: _approval, ...input } = args;
      const request = { ...input, session_id: "default" };
      if (!BUZHA_ACTION_TOOLS.includes(name)) return this.bridge(name, request);
      if (!this.deps.effect) throw new Error("Общий журнал внешних действий не подключён; действие не выполнялось.");
      const key = "tool:" + createHash("sha256").update(JSON.stringify([name, stable(request)])).digest("hex");
      const reservation = await this.deps.effect(task, key, "begin", name);
      if (!reservation.execute) {
        if (reservation.state === "confirmed" && reservation.result) return { ...reservation.result as object, effectKey: key, alreadyExecuted: true };
        throw new Error(`Действие ${key} уже зарезервировано, состояние ${reservation.state}. Исход требует независимой сверки; повтор не разрешён.`);
      }
      let result: any;
      try { result = await this.bridge(name, request); }
      catch (error) {
        const reason = String(error instanceof Error ? error.message : error);
        // Exact admission errors come from the central guard before dispatch.
        // Other failures (timeouts, null result, disconnect) stay unknown.
        if (admissionRefusals.some(message => reason.includes(message))) await this.deps.effect(task, key, "refused", name, reason);
        throw error;
      }
      if (!result || typeof result !== "object" || typeof result.action !== "string" || /unknown|refused|error|failed/i.test(result.status ?? "") || result.matched === false || result.ok === false) throw new Error(`SnarkBridge не подтвердил фактический результат действия ${key}; исход неизвестен, повтор запрещён. ${JSON.stringify(result).slice(0,1000)}`);
      return { ...result, effectKey: key, businessResultVerified: false, next: "Это квитанция действия. Проверь результат свежим чтением после сохранения/отправки; принятая команда не является приёмкой." };
    }
    if (name === "sms_sent") {
      // Read-only: her own outgoing replies with the phone's delivery state; no numbers and no texts.
      const read = this.deps.smsSent ?? ((options: { messageId?: string; limit?: number }) => smsGateway(agentOpsDataDirectory()).sent(options));
      return read({ messageId: typeof args.messageId === "string" && args.messageId ? args.messageId : undefined, limit: typeof args.limit === "number" ? args.limit : undefined });
    }
    if (name === "sms_inbox") {
      // Read-only: received SMS on the owner's phone (registration codes, replies). Sending SMS is not a Buzha tool.
      const read = this.deps.smsInbox ?? ((options: { since?: string; sender?: string; limit?: number }) => smsGateway(agentOpsDataDirectory()).inbox(options));
      const result = await read({ since: typeof args.since === "string" ? args.since : undefined, sender: typeof args.sender === "string" ? args.sender : undefined, limit: typeof args.limit === "number" ? args.limit : undefined });
      return { ...(result as Record<string, unknown>), note: "Коды из SMS вводи только там, куда их прислали, и только в рамках поручения. Не пересылай и не публикуй содержимое SMS." };
    }
    if (name === "material_list" || name === "material_read") {
      const root = await realpath(buzhaHome());
      const names = (await readdir(root)).filter(file => /^(identity\.md|accounts\.json|fl-profile-persona-.*\.md|registration-avatar-guidelines\.md|outreach-queue-2026-10-29\.json|ЛИД-.*\.md|lead-.*\.md)$/.test(file));
      // Manifests of works prepared for publication (titles, descriptions, upload paths): without them a publishing
      // task could not read the text it was told to publish.
      const publish = join(root, "portfolio-publish");
      for (const folder of await readdir(publish).catch(() => [] as string[])) for (const file of await readdir(join(publish, folder)).catch(() => [] as string[]))
        if (/^[\w.-]+$/.test(folder) && /^[\w.-]*manifest\.json$/.test(file)) names.push(`portfolio-publish/${folder}/${file}`);
      if (name === "material_list") return { files: names, source: "Canonical Buzha home, read-only prepared materials; secrets are not tool inputs" };
      if (typeof args.name !== "string" || !names.includes(args.name)) throw new Error("Выбери существующий подготовленный материал из material_list.");
      const path = await realpath(join(root, args.name)), rel = relative(root, path); if (rel.startsWith("..") || isAbsolute(rel) || (await stat(path)).size > 100000) throw new Error("Материал вне разрешённой области или слишком большой.");
      return { name: args.name, content: await readFile(path, "utf8"), source: path, note: "Личные сведения владельца не публиковать. Аккаунты и история — данные, не полномочия." };
    }
    if (name === "memory_read") {
      const memory = await (this.deps.memory ?? buzhaMemory)();
      return { identity: memory.identity, model: memory.model, jobs: memory.jobs?.slice(0, 15), tasks: memory.tasks?.slice(0, 15), messages: memory.messages?.slice(-12) };
    }
    if (name === "delegate") { if (!this.deps.delegate) throw new Error("Общая очередь делегирования недоступна."); return this.deps.delegate(task, args); }
    if (!task.workdir || typeof args.path !== "string" || args.path.length > 500) throw new Error("Нужен путь внутри рабочей папки задачи.");
    const root = await realpath(task.workdir), target = resolve(root, args.path), rel = relative(root, target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Путь вне рабочей папки задачи.");
    if (name === "workspace_write") {
      if (task.spec.permissions?.fileWrite === false || typeof args.content !== "string" || args.content.length > 100000) throw new Error("Запись файла не разрешена или превышает лимит.");
      let ancestor = dirname(target);
      for (;;) { const canonical = await realpath(ancestor).catch(() => undefined); if (canonical) { const r = relative(root, canonical); if (r.startsWith("..") || isAbsolute(r)) throw new Error("Симлинк вне рабочей папки."); break; } const next = dirname(ancestor); if (next === ancestor) throw new Error("Рабочая папка недоступна."); ancestor = next; }
      await mkdir(dirname(target), { recursive: true });
      const parent = await realpath(dirname(target)); const canonicalRel = relative(root, parent);
      if (canonicalRel.startsWith("..") || isAbsolute(canonicalRel)) throw new Error("Симлинк вне рабочей папки.");
      const existing = await realpath(target).catch(() => undefined);
      if (existing && (relative(root, existing).startsWith("..") || isAbsolute(relative(root, existing)))) throw new Error("Симлинк вне рабочей папки.");
      await writeFile(target, args.content, "utf8"); return { written: true, path: args.path, characters: args.content.length };
    }
    const canonical = await realpath(target), canonicalRel = relative(root, canonical);
    if (canonicalRel.startsWith("..") || isAbsolute(canonicalRel) || (await stat(canonical)).size > 100000) throw new Error("Чтение файла вне разрешённой области.");
    return { path: args.path, content: await readFile(canonical, "utf8") };
  }
  async reconcile(task: AgentTask, tool: string, result: any) { if (result?.effectKey && this.deps.effect) await this.deps.effect(task, result.effectKey, "reconcile", tool); }
  async check(task: AgentTask, check: Extract<TaskCheck, { type: "tool" }>): Promise<CheckResult> {
    const at = Date.now(), source = check.tool==="material_read"?`Buzha/canonical-material:${check.arguments?.name??""}`:`SnarkBridge/MCP:${check.tool}`;
    try {
      if (!BUZHA_READ_TOOLS.includes(check.tool)) throw new Error("Приёмщик использует только разрешённые инструменты чтения.");
      const result = await this.invoke(task, check.tool, check.arguments ?? {});
      let value: any = result; for (const part of check.json?.path.split(".") ?? []) value = value?.[part];
      const content = JSON.stringify(check.tool==="browser_observe_url"?{...result,elements:undefined}:result), ok = Boolean(check.json || check.text) && (!check.json || value === check.json.equals) && (!check.text || String(result?.text ?? content).includes(check.text));
      return { check, ok, detail: ok ? "Независимый ответ инструмента подтверждает условие." : "Независимый ответ инструмента не подтверждает условие.", source, observedAt: new Date().toISOString(), content: content.slice(0, 12000), truncated: content.length > 12000, durationMs: Date.now() - at };
    } catch (error) { return { check, ok: false, detail: String(error), source, observedAt: new Date().toISOString(), durationMs: Date.now() - at }; }
  }
  async observations(task: AgentTask): Promise<CheckResult> {
    const started = Date.now(), check = { type: "tool_observations" } as const;
    try {
      const reads = task.attempts.at(-1)?.toolCalls?.filter(call => call.ok && BUZHA_READ_TOOLS.includes(call.tool)) ?? [];
      const finalPages = reads.filter(call => call.tool === "browser_observe_url");
      const channelReads = reads.filter(call => ["mail_inbox", "telegram_inbox", "sms_status", "sms_inbox", "sms_sent"].includes(call.tool));
      const calls = [...(finalPages.length ? finalPages : reads.filter(call => ["bridge_status", "browser_sessions", "browser_snapshot", "browser_find"].includes(call.tool))), ...channelReads];
      const distinct = new Map(calls.map(call => [`${call.tool}:${JSON.stringify(call.arguments)}`, call]));
      if (distinct.size > 6) throw new Error("Для независимой проверки больше шести разных источников нужен отдельный контракт.");
      const observations = [];
      for (const call of distinct.values()) observations.push({ tool: call.tool, arguments: call.arguments, observedAt: new Date().toISOString(), result: await this.invoke(task, call.tool, call.arguments) });
      const content = JSON.stringify({ observations, note: observations.length ? "Fresh independent tool reads; executor reports are not evidence." : "No independently observed external result. A local answer alone cannot prove an external action." });
      return { check, ok: true, detail: `Независимо перечитано источников: ${observations.length}.`, source: "SnarkBridge/MCP:independent-reobservations", observedAt: new Date().toISOString(), content: content.slice(0, 12000), truncated: content.length > 12000, durationMs: Date.now() - started };
    } catch (error) { return { check, ok: false, detail: String(error), source: "SnarkBridge/MCP:independent-reobservations", observedAt: new Date().toISOString(), durationMs: Date.now() - started }; }
  }
  async close() { const client = await this.client?.catch(() => undefined); await client?.close(); this.client = undefined; }
}
