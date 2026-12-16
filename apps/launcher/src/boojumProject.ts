import { projectPayload, type ProjectLink } from "./projectLinks";
import type { WorkshopRequest } from "./WorkshopToolsCatalog";

export async function openBoojumRoute(request: WorkshopRequest, project: ProjectLink, file: string, registered: string) {
  const studio = new URL(registered);
  if (studio.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(studio.hostname)) throw new Error("Нужен локальный Boojum.");
  const popup = window.open("about:blank", "_blank");
  if (!popup) throw new Error("Разрешите открытие окна Boojum.");
  try {
    const { filename, text } = await request<{ filename: string; text: string }>("/api/agent-ops/project-route", {
      method: "POST", body: JSON.stringify({ ...projectPayload(project), file }),
    });
    const { url } = await request<{ url: string }>("/api/system/apps/boojum/open", { method: "POST" });
    const destination = new URL(url);
    if (destination.origin !== studio.origin) throw new Error("Адрес Boojum изменился. Обновите список приложений.");
    const nonce = crypto.randomUUID();
    destination.hash = "workshop-route=" + nonce;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: string) => {
        window.removeEventListener("message", receive);
        clearTimeout(timer);
        if (error) reject(new Error(error)); else resolve();
      };
      function receive(event: MessageEvent) {
        if (event.origin !== studio.origin || event.source !== popup || event.data?.nonce !== nonce) return;
        if (event.data.type === "workshop-ready") popup?.postMessage({ type: "workshop-route", nonce, filename, text }, studio.origin);
        if (event.data.type === "workshop-imported") finish();
        if (event.data.type === "workshop-import-failed") finish("Boojum не смог прочитать маршрут. Проверьте формат файла.");
      }
      const timer = window.setTimeout(() => finish("Boojum не подтвердил открытие маршрута."), 30_000);
      window.addEventListener("message", receive);
      popup.location.href = destination.href;
    });
  } catch (error) {
    popup.close();
    throw error;
  }
}
