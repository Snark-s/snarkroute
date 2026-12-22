import { useEffect, useState } from "react";
import { useOwnerSession, workshopRequest } from "./ownerSession";
import { MediaPreview } from "./TaskAttachments";
import { humanError } from "./workshopResource";

/** What an accepted task left behind, for the owner: shown here, opened by its own program, or found in its folder. */
export function ResultMedia({ apiBase, taskId, names }: { apiBase: string; taskId: string; names: string[] }) {
  const [picked, setPicked] = useState<number[]>([]);
  const { hasToken } = useOwnerSession();
  const supported = names.map((name, i) => ({ name, i })).filter(file => /\.(png|jpe?g|gif|webp|mp4|webm|mp3|wav|ogg)$/i.test(file.name));
  if (!hasToken || !supported.length) return null;
  // Up to three side by side: that is how variants are compared.
  const toggle = (i: number) => setPicked(old => old.includes(i) ? old.filter(item => item !== i) : [...old, i].slice(-3));
  return <div className="taskResultMedia">
    <small>Файлы результата · до 16 МиБ. Нажми два или три, чтобы сравнить рядом.</small>
    {supported.map(({ name, i }) => <button type="button" className="secretaryButton" key={i} aria-pressed={picked.includes(i)} onClick={() => toggle(i)}>{name}</button>)}
    {picked.length > 0 && <div className="taskResultCompare" data-count={picked.length}>{picked.map(i => <figure key={i}><ResultMediaItem apiBase={apiBase} taskId={taskId} index={i} name={names[i]!} /><figcaption>{names[i]}</figcaption></figure>)}</div>}
  </div>;
}

function ResultMediaItem({ apiBase, taskId, index, name }: { apiBase: string; taskId: string; index: number; name: string }) {
  const { hasToken, revision } = useOwnerSession();
  const path = "/api/agent-ops/tasks/" + encodeURIComponent(taskId) + "/media-result?index=" + index;
  // Do not keep multi-megabyte media in the polling cache after a card is closed.
  const [media, setMedia] = useState<{ key: string; src?: string; error?: string }>();
  const key = path + "@" + revision;
  useEffect(() => {
    if (!hasToken) { setMedia(undefined); return; }
    const controller = new AbortController();
    setMedia(undefined);
    void workshopRequest<{ data: string; mime: string }>(apiBase, path, { signal: controller.signal }, true, 30000)
      .then(reply => {
        if (!controller.signal.aborted) setMedia({ key, src: "data:" + reply.mime + ";base64," + reply.data });
      }).catch(error => {
        if (!controller.signal.aborted) setMedia({ key, error: humanError(error, "Предпросмотр недоступен.") });
      });
    return () => controller.abort();
  }, [apiBase, hasToken, index, key, path]);
  if (media?.key !== key) return <small role="status">Загружаю предпросмотр…</small>;
  return media.error ? <small role="alert">{media.error}</small> : media.src ? <MediaPreview name={name} src={media.src} /> : null;
}

/** Documents a person reads or listens to. Programs, scripts, pages and files that can carry macros are opened from the folder, knowingly. */
export const OPENABLE = /\.(pdf|docx|xlsx|pptx|odt|ods|rtf|txt|md|csv|png|jpe?g|webp|gif|mp4|webm|mp3|wav|ogg)$/i;
export function ResultFiles({ apiBase, taskId, names }: { apiBase: string; taskId: string; names: string[] }) {
  const [busy, setBusy] = useState<number>(), [message, setMessage] = useState("");
  const files = names.map((name, index) => ({ name, index })).filter(file => OPENABLE.test(file.name));
  if (!files.length) return null;
  const open = async (index: number) => {
    setBusy(index); setMessage("");
    try { await workshopRequest(apiBase, "/api/agent-ops/tasks/" + encodeURIComponent(taskId) + "/open-file", { method: "POST", body: JSON.stringify({ index }) }, true, 20_000); setMessage("Открыто: " + names[index]); }
    catch (reason) { setMessage(humanError(reason)); }
    finally { setBusy(undefined); }
  };
  return <details onToggle={event => event.stopPropagation()}><summary>Открыть документ в своей программе ({files.length})</summary>
    {files.slice(0, 40).map(file => <button type="button" className="secretaryButton" key={file.index} disabled={busy !== undefined} aria-label={"Открыть " + file.name} onClick={() => void open(file.index)}>{file.name}</button>)}
    {message ? <small role="status">{message}</small> : null}</details>;
}

export function OpenFolder({ apiBase, taskId }: { apiBase: string; taskId: string }) {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const open = async () => {
    setBusy(true); setMessage("");
    try { await workshopRequest(apiBase, "/api/agent-ops/tasks/" + encodeURIComponent(taskId) + "/open-folder", { method: "POST", body: "{}" }, true, 20_000); setMessage("Папка открыта в Проводнике."); }
    catch (reason) { setMessage(humanError(reason)); }
    finally { setBusy(false); }
  };
  return <p><button type="button" className="secretaryButton" disabled={busy} onClick={() => void open()}>Открыть папку</button>{message ? <small role="status"> {message}</small> : null}</p>;
}
