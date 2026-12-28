export type DataState = "idle" | "loading" | "ready" | "empty" | "stale" | "unauthorized" | "forbidden" | "unavailable" | "error";
export type DataSnapshot<T> = { state: DataState; value?: T; updatedAt?: number; detail?: string };

export class WorkshopHttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

export const dataMessages: Record<DataState, string> = {
  idle: "Данные ещё не запрашивались.",
  loading: "Загружаю данные…",
  ready: "",
  empty: "",
  stale: "Не удалось обновить данные.",
  unauthorized: "Войдите как владелец.",
  forbidden: "Для просмотра нужны дополнительные права.",
  unavailable: "Источник временно недоступен.",
  error: "Не удалось получить данные.",
};

/** What the owner reads when a request fails. Messages of our own server are already Russian and pass as they are. */
export function humanError(error: unknown, fallback = "Не получилось. Попробуй ещё раз."): string {
  const name = error instanceof Error ? error.name : "", text = (error instanceof Error ? error.message : typeof error === "string" ? error : "").trim();
  if (name === "TimeoutError" || /timed? ?out/i.test(text)) return "Сервер не ответил вовремя.";
  if (name === "AbortError" || /aborted/i.test(text)) return "Запрос прерван.";
  if (/^(Failed to fetch|NetworkError|Load failed|fetch failed)/i.test(text)) return "Нет связи с сервером Мастерской.";
  const status = Number(text.match(/^(?:Error: )?HTTP (\d{3})\b/)?.[1]), rest = text.replace(/^(?:Error: )?HTTP \d{3}\s*[:·]?\s*/, "");
  if (status) return /[а-яё]/i.test(rest) ? rest : status === 401 ? "Войди как владелец." : status === 403 ? "Для этого нужны права владельца." : status === 404 ? "Этого на сервере нет." : status >= 500 || status === 429 ? "Источник временно недоступен." : "Сервер отклонил запрос.";
  return /[а-яё]/i.test(text) ? text : text ? `${fallback} (${text.slice(0, 200)})` : fallback;
}

export function dataFailure(error: unknown): Pick<DataSnapshot<never>, "state" | "detail"> {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof WorkshopHttpError) {
    const { status } = error;
    if (error.code === "AGENT_OPS_LOADING") return { state: "loading", detail };
    const state = status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 429 || status >= 500 ? "unavailable" : "error";
    return { state, detail: `HTTP ${status} · ${detail}` };
  }
  return { state: error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError") ? "unavailable" : "error", detail };
}

export async function readWorkshopJson<T>(url: string, init: RequestInit = {}, timeoutMs = 30_000): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const response = await fetch(url, { ...init, cache: "no-store", signal });
  const body = await response.json().catch(() => undefined) as (T & { ok?: boolean; error?: string; code?: string }) | undefined;
  if (!response.ok || body?.ok === false) throw new WorkshopHttpError(response.ok ? 400 : response.status, body?.error ?? response.statusText, body?.code);
  if (body === undefined) throw new Error("Ответ не содержит JSON.");
  return body;
}

const STARTING_POLL_MS = 3000;
type Listener<T> = { notify: () => void; interval: (data: T | undefined) => number };

export class WorkshopResource<T> {
  private snapshot: DataSnapshot<T> = { state: "idle" };
  private listeners = new Set<Listener<T>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private request: AbortController | undefined;
  private failures = 0;
  /** The server answers that it is still starting: ask again soon, this is not a failure to back off from. */
  private starting = false;
  private attemptedAt: number | undefined;
  private dirty = true;

  constructor(private readonly load: (signal: AbortSignal) => Promise<T>, private readonly empty?: (value: T) => boolean) {}

  getSnapshot = () => this.snapshot;
  get active() { return this.listeners.size > 0; }

  subscribe(notify: () => void, interval: Listener<T>["interval"]) {
    const listener = { notify, interval };
    this.listeners.add(listener);
    this.schedule();
    return () => {
      this.listeners.delete(listener);
      if (this.active) this.schedule();
      else {
        clearTimeout(this.timer);
        this.request?.abort();
      }
    };
  }

  invalidate() {
    this.dirty = true;
    this.request?.abort();
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.active || this.request) return;
    const interval = Math.min(...[...this.listeners].map(listener => listener.interval(this.snapshot.value)));
    const delay = this.starting ? STARTING_POLL_MS : this.failures ? Math.min(300_000, Math.max(interval, 5000) * 2 ** Math.min(6, this.failures)) : interval;
    if (!this.dirty && !Number.isFinite(delay)) return;
    const until = this.dirty ? 0 : Math.max(0, (this.attemptedAt ?? 0) + delay - Date.now());
    this.timer = setTimeout(() => void this.refresh(), until);
  }

  private publish(snapshot: DataSnapshot<T>) {
    this.snapshot = snapshot;
    for (const { notify } of this.listeners) notify();
  }

  private async refresh() {
    if (!this.active || this.request) return;
    const request = new AbortController();
    this.request = request;
    this.dirty = false;
    if (!this.snapshot.value && !this.failures) this.publish({ state: "loading" });
    try {
      const value = await this.load(request.signal);
      if (request.signal.aborted) return;
      this.failures = 0; this.starting = false;
      this.publish({ state: this.empty?.(value) ? "empty" : "ready", value, updatedAt: Date.now() });
    } catch (error) {
      if (request.signal.aborted) return;
      const issue = dataFailure(error);
      this.starting = issue.state === "loading";
      if (!this.starting) this.failures++;
      const mayRetain = issue.state !== "unauthorized" && issue.state !== "forbidden";
      if (mayRetain && this.snapshot.updatedAt !== undefined) {
        this.publish({ ...this.snapshot, state: "stale", detail: issue.detail });
      } else this.publish(issue);
    } finally {
      if (request.signal.aborted) this.dirty = true;
      else this.attemptedAt = Date.now();
      this.request = undefined;
      this.schedule();
    }
  }
}
