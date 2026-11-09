import { ownerHeaders } from "./AgentOpsPanel";

export type ProjectPublisherStatus = {
  ok: boolean;
  service: "project-publisher-control";
  port: number;
  url: string;
  root: string;
  available: boolean;
  running: boolean;
  healthy: boolean;
  managed: boolean;
  external: boolean;
  pid?: number;
  operation: null | { id: string; action: string; state: string; error?: string };
  error?: string;
};

async function parse(response: Response): Promise<ProjectPublisherStatus> {
  const result = await response.json().catch(() => ({})) as ProjectPublisherStatus;
  if (!response.ok || !result.ok) throw new Error(`HTTP ${response.status}: ${result.error || response.statusText || "Project Publisher control is unavailable"}`);
  if (result.service !== "project-publisher-control") throw new Error("Получен ответ другого сервиса вместо Project Publisher");
  return result;
}

export async function readProjectPublisherStatus(base: string, fetcher: typeof fetch = fetch) {
  return parse(await fetcher(`${base}/project-publisher/status`, { signal: AbortSignal.timeout(3000) }));
}

export async function changeProjectPublisher(
  base: string,
  action: "start" | "stop" | "restart",
  fetcher: typeof fetch = fetch
) {
  return parse(await fetcher(`${base}/project-publisher/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...await ownerHeaders() },
    body: "{}",
    signal: AbortSignal.timeout(70000)
  }));
}

/** Control status probes Publisher's /health; a listening port alone is not readiness. */
export async function waitForProjectPublisherHealth(
  base: string,
  status: ProjectPublisherStatus,
  { fetcher = fetch, wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)), timeoutMs = 65000 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (status.operation?.state === "error") throw new Error(status.operation.error || "Ошибка запуска Project Publisher");
    if (status.external) throw new Error("Порт Project Publisher занят процессом вне Мастерской");
    if (status.running && status.healthy) return status;
    if (Date.now() >= deadline) throw new Error("Project Publisher: /health не подтвердил готовность вовремя");
    await wait(500);
    status = await readProjectPublisherStatus(base, fetcher);
  }
}
