import { useEffect, useRef, useState, type FormEvent } from "react";
import { KeyRound } from "lucide-react";
import { workshopRequest } from "./ownerSession";

type Settings = { gemini?: { configured: boolean }; geminiFree?: { configured: boolean; model?: string } };

export function ProviderKeysCard({ apiBase, owner }: { apiBase: string; owner: boolean }) {
  const [configured, setConfigured] = useState<boolean>();
  const [freeConfigured, setFreeConfigured] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [freeBusy, setFreeBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [freeMessage, setFreeMessage] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const freeInputRef = useRef<HTMLInputElement>(null);
  const requestInFlight = useRef(false);
  const freeRequestInFlight = useRef(false);

  useEffect(() => {
    setConfigured(undefined);
    setFreeConfigured(undefined);
    setMessage("");
    setFreeMessage("");
    if (!owner) return;
    let active = true;
    void workshopRequest<Settings>(apiBase, "/api/settings", {}, true).then(
      result => { if (active) { setConfigured(result.gemini?.configured === true); setFreeConfigured(result.geminiFree?.configured === true); } },
      () => { if (active) setMessage("Не удалось прочитать статус ключа."); },
    );
    return () => { active = false; };
  }, [apiBase, owner]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!owner || requestInFlight.current) return;
    const value = inputRef.current?.value.trim();
    if (!value || /\s/.test(value)) {
      setMessage("Вставь ключ целиком, без пробелов.");
      return;
    }
    requestInFlight.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await workshopRequest<Settings & { ok: boolean }>(
        apiBase, "/api/settings/gemini-token",
        { method: "POST", body: JSON.stringify({ geminiApiKey: value }) }, true,
      );
      if (!result.ok || result.gemini?.configured !== true) throw new Error("not saved");
      if (inputRef.current) inputRef.current.value = "";
      setConfigured(true);
      setMessage("Ключ сохранён. Доступ к моделям ещё не проверен.");
      window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
    } catch {
      // Не выводим ответ сервера: ошибка не должна раскрывать секрет.
      setMessage("Не удалось сохранить ключ. Проверь подключение к серверу и повтори.");
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  }

  // Отдельный бесплатный канал: свой ключ проекта без биллинга, платный ключ он не заменяет.
  async function saveFree(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!owner || freeRequestInFlight.current) return;
    const value = freeInputRef.current?.value.trim();
    if (!value || /\s/.test(value)) {
      setFreeMessage("Вставь ключ целиком, без пробелов.");
      return;
    }
    freeRequestInFlight.current = true;
    setFreeBusy(true);
    setFreeMessage("");
    try {
      const result = await workshopRequest<Settings & { ok: boolean }>(
        apiBase, "/api/settings/gemini-free-token",
        { method: "POST", body: JSON.stringify({ geminiFreeApiKey: value }) }, true,
      );
      if (!result.ok || result.geminiFree?.configured !== true) throw new Error("not saved");
      if (freeInputRef.current) freeInputRef.current.value = "";
      setFreeConfigured(true);
      setFreeMessage("Ключ сохранён. Гелий и Гидроген появятся в выборе исполнителя, как только Google их покажет.");
      window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
    } catch {
      setFreeMessage("Не удалось сохранить ключ. Проверь подключение к серверу и повтори.");
    } finally {
      freeRequestInFlight.current = false;
      setFreeBusy(false);
    }
  }

  return <section className="workshopDeskCard" aria-label="API-ключи">
    <h2 style={{ display: "flex", alignItems: "center", gap: 8 }}><KeyRound size={20} /> API-ключи</h2>
    {!owner ? <p>Войди как владелец, чтобы управлять ключами.</p> : <>
      <form onSubmit={save} autoComplete="off" style={{ display: "grid", gap: 10 }}>
        <strong>Google Gemini</strong>
        <span className={configured ? "status on" : "status"}>{configured === undefined ? "Статус пока неизвестен" : configured ? "Ключ сохранён" : "Ключ не задан"}</span>
        <label htmlFor="workshop-gemini-api-key">GEMINI_API_KEY</label>
        <input ref={inputRef} id="workshop-gemini-api-key" type="password" autoComplete="off" spellCheck={false} required disabled={busy}
          placeholder={configured ? "Вставь новый ключ для замены" : "Вставь ключ из Google AI Studio"}
          style={{ width: "100%", boxSizing: "border-box", padding: "10px", background: "#101522", color: "inherit", border: "1px solid #444d63", borderRadius: 8 }} />
        <button className="secretaryButton" type="submit" disabled={busy}>{busy ? "Сохраняю…" : "Сохранить ключ"}</button>
      </form>
      <p role="status" aria-live="polite">{message}</p>
      <a href="https://aistudio.google.com/api-keys" target="_blank" rel="noopener noreferrer">Ключи в Google AI Studio ↗</a>
      <form onSubmit={saveFree} autoComplete="off" style={{ display: "grid", gap: 10, marginTop: 18 }}>
        <strong>Google Gemini · бесплатный канал</strong>
        <span className={freeConfigured ? "status on" : "status"}>{freeConfigured === undefined ? "Статус пока неизвестен" : freeConfigured ? "Ключ сохранён" : "Ключ не задан"}</span>
        <label htmlFor="workshop-gemini-free-api-key">GEMINI_FREE_API_KEY</label>
        <input ref={freeInputRef} id="workshop-gemini-free-api-key" type="password" autoComplete="off" spellCheck={false} required disabled={freeBusy}
          placeholder={freeConfigured ? "Вставь новый ключ для замены" : "Ключ проекта Google без биллинга"}
          style={{ width: "100%", boxSizing: "border-box", padding: "10px", background: "#101522", color: "inherit", border: "1px solid #444d63", borderRadius: 8 }} />
        <small>Открывает Gemini Helium и Hydrogen для задач. Google может использовать бесплатные запросы для обучения. Платный ключ он не заменяет; без своего ключа канал закрыт и на платный не переходит.</small>
        <button className="secretaryButton" type="submit" disabled={freeBusy}>{freeBusy ? "Сохраняю…" : "Сохранить бесплатный ключ"}</button>
      </form>
      <p role="status" aria-live="polite">{freeMessage}</p>
    </>}
  </section>;
}
