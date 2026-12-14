// The launcher opens a fresh local tab. A normal Studio tab must never accept a route from a message.
export function receiveWorkshopRoute(importFile: (name: string, text: string) => void) {
  const nonce = /^#workshop-route=([a-f0-9-]{36})$/.exec(location.hash)?.[1];
  const opener = window.opener;
  if (!nonce || !opener || !["127.0.0.1", "localhost"].includes(location.hostname)) return;
  const trusted = import.meta.env.VITE_WORKSHOP_ORIGIN || "http://127.0.0.1:5172";
  const stop = () => { window.removeEventListener("message", receive); clearTimeout(timer); };
  function receive(event: MessageEvent) {
    if (event.source !== opener || event.origin !== trusted || event.data?.nonce !== nonce || event.data.type !== "workshop-route") return;
    stop();
    history.replaceState(null, "", location.pathname + location.search);
    const { filename, text } = event.data;
    try {
      if (typeof filename !== "string" || /[\\/]/.test(filename) || typeof text !== "string" || text.length > 1_048_576) throw new Error("Invalid route");
      importFile(filename, text);
      opener.postMessage({ type: "workshop-imported", nonce }, trusted);
    } catch {
      opener.postMessage({ type: "workshop-import-failed", nonce }, trusted);
    } finally { window.opener = null; }
  }
  const timer = window.setTimeout(stop, 30_000);
  window.addEventListener("message", receive);
  opener.postMessage({ type: "workshop-ready", nonce }, trusted);
  return stop;
}
