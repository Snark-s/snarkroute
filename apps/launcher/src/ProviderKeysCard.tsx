import { useEffect, useRef, useState, type FormEvent } from "react";
import { KeyRound } from "lucide-react";
import { workshopRequest } from "./ownerSession";

type Settings = { gemini?: { configured: boolean } };

export function ProviderKeysCard({ apiBase, owner }: { apiBase: string; owner: boolean }) {
  const [configured, setConfigured] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const requestInFlight = useRef(false);

  useEffect(() => {
    setConfigured(undefined);
    setMessage("");
    if (!owner) return;
    let active = true;
    void workshopRequest<Settings>(apiBase, "/api/settings", {}, true).then(
      result => { if (active) setConfigured(result.gemini?.configured === true); },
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
    </>}
  </section>;
}
