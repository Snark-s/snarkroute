import { useEffect, useRef, useState } from "react";
import { FilePlus2, FolderPlus, X } from "lucide-react";
import { formats, localFile, type DraftFile } from "./draftFiles";
import "./taskMaterials.css";

export function MediaPreview({ src, name }: { src: string; name: string }) {
  if (/\.(png|jpe?g|webp|gif)$/i.test(name)) return <img src={src} alt={name} loading="lazy" />;
  if (/\.(mp4|webm)$/i.test(name)) return <video aria-label={name} controls preload="metadata" src={src} />;
  if (/\.(mp3|wav|ogg)$/i.test(name)) return <audio aria-label={name} controls preload="metadata" src={src} />;
  return null;
}

function DraftPreview({ file }: { file: DraftFile }) {
  const [preview, setPreview] = useState<{ src?: string; text?: string; error?: string }>({});
  useEffect(() => {
    let cancelled = false, src: string | undefined;
    void localFile(file).then(async blob => {
      if (/\.(txt|md|csv|json|ya?ml)$/i.test(file.name)) {
        const text = await blob.slice(0, 8192).text();
        if (!cancelled) setPreview({ text: text + (blob.size > 8192 ? "\n…" : "") });
      } else if (!cancelled) {
        src = URL.createObjectURL(blob);
        setPreview({ src });
      }
    }).catch(() => { if (!cancelled) setPreview({ error: "Файл недоступен. Добавьте его заново." }); });
    return () => { cancelled = true; if (src) URL.revokeObjectURL(src); };
  }, [file]);
  return <>
    {preview.src && <MediaPreview src={preview.src} name={file.name} />}
    {preview.text && <pre>{preview.text}</pre>}
    {preview.error && <small role="alert">{preview.error}</small>}
  </>;
}

export function TaskAttachments({ items, add, remove, links, setLinks, disabled, loading }: {
  items: DraftFile[]; add: (files: File[]) => void; remove: (id: string) => void;
  links: string; setLinks: (text: string) => void; disabled: boolean; loading: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  function selected(field: HTMLInputElement) {
    if (field.files?.length) add(Array.from(field.files));
    field.value = "";
  }
  return <section className="taskMaterials" aria-label="Материалы поручения">
    <div className="taskMaterialActions">
      <input ref={input} type="file" hidden multiple accept={formats} aria-label="Файлы поручения"
        onChange={e => selected(e.currentTarget)} />
      <input ref={folder} type="file" hidden multiple {...{ webkitdirectory: "" }} aria-label="Папка с материалами"
        onChange={e => selected(e.currentTarget)} />
      <button type="button" className="secretaryButton" disabled={disabled} onClick={() => input.current?.click()}>
        <FilePlus2 size={15} aria-hidden="true" /> Файлы</button>
      <button type="button" className="secretaryButton" disabled={disabled} onClick={() => folder.current?.click()}>
        <FolderPlus size={15} aria-hidden="true" /> Папка</button>
      <small>{loading ? "Добавляю…" : "Перетащите файлы или вставьте изображение в поле поручения"}</small>
    </div>
    <details>
      <summary>Ссылки и форматы{links.trim() && " · есть ссылки"}</summary>
      <label>Ссылки, по одной на строку<textarea rows={2} value={links} disabled={disabled}
        onChange={e => setLinks(e.target.value)} placeholder="https://" /></label>
      <small>До 10 ссылок и 12 файлов, всего до 8 МиБ. Из папки добавятся копии файлов, включая вложенные папки.
        Форматы — {formats.replaceAll(",", ", ")}. Текст в UTF-8. До отправки файлы хранятся в этом браузере.</small>
    </details>
    {!!items.length && <ul>{items.map(file => <li key={file.id}>
      <div className="taskMaterialActions"><strong>{file.name}</strong><small>{Math.ceil(file.size / 1024)} КиБ</small>
        <button type="button" disabled={disabled} aria-label={"Убрать " + file.name} className="secretaryButton"
          onClick={() => remove(file.id)}><X size={15} aria-hidden="true" /></button></div>
      <DraftPreview file={file} />
    </li>)}</ul>}
  </section>;
}
