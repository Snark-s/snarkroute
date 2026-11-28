import { createHash } from "node:crypto";

export type InboxChannel = "gmail" | "telegram" | "sms";
export type InboxMessage = { id: string; summary: string; selector?: string; receivedAt?: string; trusted?: boolean; fromOwner?: boolean };
export type InboxObservation = { available: boolean; channel?: InboxChannel; reason?: string; source?: string; observedAt?: string; messages: InboxMessage[]; [key: string]: unknown };

export const BUZHA_GMAIL = "buzha.studio@gmail.com";
export const BUZHA_BROWSER_LOCK = "browser:snarkbridge:profile-13";
export const BUZHA_INBOX_URLS = { gmail: "https://mail.google.com/mail/u/0/#inbox", telegram: "https://web.telegram.org/a/" };
// A visible row is a change signal, not an IMAP/message-id claim. Ignore changing clock labels.
function fingerprint(label: string): string {
  return createHash("sha256").update(label.replace(/\b\d{1,2}:\d{2}(?:\s*[AP]M)?\b/gi, "").replace(/\s+/g, " ").trim()).digest("hex");
}

export async function readBrowserInbox(channel: "gmail" | "telegram", deps: {
  observe: (url: string) => Promise<any>;
  find: (args: Record<string, unknown>) => Promise<any>;
  snapshot?: (tabId: string) => Promise<any>;
}): Promise<InboxObservation> {
  const source = BUZHA_INBOX_URLS[channel];
  let page = await deps.observe(source);
  // Document readiness precedes the account/chat UI in these web apps.
  // Retry only snapshots of the same observer; never navigation or sending.
  for (let attempt = 0; attempt < 8; attempt++) {
    const text = String(page.text ?? "").trim(), title = String(page.title ?? "").toLowerCase();
    const wrongAccount = channel === "gmail" && /[\w.+-]+@[\w.-]+/.test(title) && !title.includes(BUZHA_GMAIL);
    const ready = channel === "gmail" ? title.includes(BUZHA_GMAIL) && Boolean(text) : Boolean(text) && !/^Telegram(?: Web)?$/i.test(text);
    if (wrongAccount || ready || !deps.snapshot) break;
    await new Promise(resolve => setTimeout(resolve, 250));
    const next = await deps.snapshot(page.observerTabId);
    const expected = new URL(source), actual = new URL(next.url);
    if (actual.origin !== expected.origin || actual.pathname.replace(/\/$/, "") !== expected.pathname.replace(/\/$/, "") || expected.hash && actual.hash !== expected.hash) {
      return { channel, source, available: false, reason: "observer_source_changed", messages: [] };
    }
    page = { ...page, ...next, observerTabId: page.observerTabId, observedAt: new Date().toISOString() };
  }
  const base = { channel, source, observedAt: page.observedAt, observerTabId: page.observerTabId, messages: [] };
  const text = String(page.text ?? "");
  if (!text.trim()) return { ...base, available: false, reason: "empty_page" };
  if (channel === "gmail" && !String(page.title).toLowerCase().includes(BUZHA_GMAIL)) return { ...base, available: false, reason: "account_mismatch", expectedAccount: BUZHA_GMAIL };
  if (channel === "telegram" && /Log in to Telegram|Log in by phone|Sign in to Telegram|QR Code|Вход в Telegram|Войти по номеру|Войти в Telegram|Ваш номер телефона/i.test(text)) {
    return { ...base, available: false, reason: "external_barrier", next: "Нужен первый вход владельца в отдельный аккаунт Бужи в Chrome Profile 13; бот Секретаря не используется." };
  }
  const found = await deps.find({ tab_id: page.observerTabId, query: "", ...(channel === "gmail" ? { role: "row" } : {}), limit: 100 });
  const rows = (found.matches ?? []).filter((row: any) => typeof row.label === "string" && row.label.trim() && typeof row.selector === "string" &&
    (channel === "gmail" ? row.role === "row" && row.tag === "tr" :
      ["listitem", "option"].includes(row.role) || row.tag === "a" && /LeftColumn|chatlist|chat-list/i.test(row.selector)));
  if (channel === "gmail" && !rows.length && !/No conversations|inbox is empty|no new (?:mail|messages)|нет (?:писем|новых сообщений)|писем нет|входящих нет/i.test(text)) {
    return { ...base, available: false, reason: "inbox_list_unconfirmed" };
  }
  // Never substitute page chrome or an opaque text digest for an actual chat list.
  if (channel === "telegram" && !rows.length) return { ...base, available: false, reason: "chat_list_unconfirmed", text: text.slice(0, 4000), next: "Проверь вход и список чатов через свежий browser_snapshot; отсутствие распознанных строк не доказывает пустой ящик." };
  const messages = rows.map((row: any) => ({ id: fingerprint(row.label), summary: row.label.slice(0, 2000), selector: row.selector }));
  return { ...base, available: true, ...(channel === "gmail" ? { account: BUZHA_GMAIL } : {}), messages,
    idStrategy: "visible-content-sha256", note: "Это видимые строки текущего списка, не полный архив. Открой строку по свежему selector и прочитай всю цепочку перед ответом. Изменение строки может быть своим исходящим: на свои письма не отвечай. Отправку подтверждай свежим чтением цепочки/Отправленных." };
}
