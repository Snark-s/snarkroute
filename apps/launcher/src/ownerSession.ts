import { useSyncExternalStore } from "react";
import { readWorkshopJson, WorkshopHttpError, type DataState } from "./workshopResource";

const sessionKey = "snarkroute.ownerSession";
const changedEvent = "snarkroute:owner-session-changed";
const controlBase = `http://127.0.0.1:${import.meta.env.VITE_LAUNCHER_CONTROL_PORT || 5176}`;
let token: string | undefined;
let version = 0;
let attemptedExchange: Promise<void> | undefined;

function stored(): string | undefined {
  try { return localStorage.getItem(sessionKey) ?? undefined; } catch { return undefined; }
}

export function currentOwnerToken() { return token; }

function changeSession(value: string | undefined, persist: boolean) {
  if (value === token) return;
  token = value;
  version++;
  if (persist) {
    try { if (value) localStorage.setItem(sessionKey, value); else localStorage.removeItem(sessionKey); } catch { /* private browsing */ }
  }
  window.dispatchEvent(new Event(changedEvent));
  window.dispatchEvent(new Event("snarkroute:agent-ops-changed"));
}

if (typeof window !== "undefined") {
  token = stored();
  window.addEventListener("storage", event => {
    if (event.key === sessionKey || event.key === null) changeSession(stored(), false);
  });
}

function subscribe(notify: () => void) {
  window.addEventListener(changedEvent, notify);
  return () => window.removeEventListener(changedEvent, notify);
}

/** Revisions separate cached private responses across credentials and late 401s. */
export function useOwnerSession() {
  const revision = useSyncExternalStore(subscribe, () => version, () => 0);
  return { revision, hasToken: Boolean(token) };
}

/** While the server is starting or silent nobody has refused this owner: his session is kept and he must not log in again. */
export function ownerPrompt(signedIn: boolean, state: DataState): string | undefined {
  if (!signedIn) return undefined;
  if (state === "idle" || state === "loading") return "Диспетчер загружается. Входить заново не нужно.";
  if (state === "unavailable" || state === "stale") return "SnarkRoute пока не отвечает. Твой вход сохранён.";
  return undefined;
}

export class OwnerLoginRequired extends WorkshopHttpError {
  constructor() {
    super(401, "Нужен вход владельца. Нажмите «Войти как владелец».");
    this.name = "OwnerLoginRequired";
  }
}

export function rejectOwnerSession(presented: string | undefined) {
  if (presented && presented === token) changeSession(undefined, true);
}

export async function ownerHeaders(): Promise<Record<string, string>> {
  return token ? { "x-snarkroute-owner-session": token } : {};
}

export async function workshopRequest<T>(apiBase: string, path: string, init: RequestInit = {}, ownerOnly = false, timeoutMs?: number) {
  const presented = token;
  if (ownerOnly && !presented) throw new OwnerLoginRequired();
  const headers = new Headers(init.headers);
  if (presented) headers.set("x-snarkroute-owner-session", presented);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  try { return await readWorkshopJson<T>(apiBase + path, { ...init, headers }, timeoutMs); }
  catch (error) {
    if (error instanceof WorkshopHttpError && error.status === 401) rejectOwnerSession(presented);
    throw error;
  }
}

async function exchange(apiBase: string, code: string) {
  const result = await readWorkshopJson<{ session?: string }>(`${apiBase}/api/agent-ops/owner-session`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(10_000),
  });
  if (!result.session) throw new Error("Код входа не принят.");
  changeSession(result.session, true);
}

export function redeemOwnerCode(apiBase: string): Promise<void> {
  if (attemptedExchange) return attemptedExchange;
  const hash = location.hash.slice(1);
  const parameters = new URLSearchParams(hash);
  const code = parameters.get("owner-code");
  if (!code) return Promise.resolve();
  parameters.delete("owner-code");
  const rest = [...parameters.keys()].length === 1 && hash.startsWith([...parameters.keys()][0] + "&")
    ? [...parameters.keys()][0] : parameters.toString();
  history.replaceState(history.state, "", location.pathname + location.search + (rest ? "#" + rest : ""));
  attemptedExchange = exchange(apiBase, code).finally(() => { attemptedExchange = undefined; });
  return attemptedExchange;
}

export async function requestOwnerLogin(): Promise<void> {
  if (import.meta.env.VITE_WORKSHOP_PREVIEW === "1") {
    await exchange(location.origin, "test-workshop");
    return;
  }
  const response = await fetch(`${controlBase}/owner-login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("Лаунчер не открыл вход. Откройте его ярлыком Мастерской.");
}
