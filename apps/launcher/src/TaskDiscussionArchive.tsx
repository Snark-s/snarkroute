import { useWorkshopActive } from "./workshopActivity";
import { useEffect, useState } from "react";
import { workshopRequest } from "./ownerSession";
import { DecisionDialogue } from "./DecisionDialogue";

type Item = { key: string; question: string; taskId?: string; decided: boolean; messages: number; updatedAt: string };

export function TaskDiscussionArchive({ apiBase, count }: { apiBase: string; count?: number }) {
  const [items, setItems] = useState<Item[]>([]);
  const [open, setOpen] = useState("");
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [expanded, setExpanded] = useState(false);
  const active = useWorkshopActive();
  useEffect(() => {
    if (!active || !expanded) return;
    const controller = new AbortController();
    const path = "/api/agent-ops/secretary/discussions" + (query ? "?q=" + encodeURIComponent(query) : "");
    setStatus("Загружаю обсуждения…");
    setItems([]);
    workshopRequest<{ discussions: Item[] }>(apiBase, path, { signal: controller.signal }, true)
      .then(body => {
        if (controller.signal.aborted) return;
        const history = body.discussions.filter(i => i.decided || i.messages > 0);
        setItems(history);
        setStatus(history.length ? "" : "Сохранённых обсуждений по этому запросу нет.");
      }).catch(() => {
        if (!controller.signal.aborted) setStatus("Не удалось загрузить историю. Закрой и снова открой раздел.");
      });
    return () => controller.abort();
  }, [apiBase, active, expanded, count, query]);
  return <details className="secretaryArchive" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>Сохранённые обсуждения и решения</summary>
    {expanded && <div className="secretaryArchiveList">
      <form className="attentionTools" onSubmit={event => { event.preventDefault(); setQuery(draft.trim()); }}>
        <input type="search" aria-label="Поиск в обсуждениях" placeholder="Вопрос, сообщение или ответ" maxLength={200}
          value={draft} onChange={event => setDraft(event.target.value)} />
        <button className="secretaryButton" type="submit">Найти в истории</button>
      </form>
      {status && <p role="status">{status}</p>}
      {items.map(item => <details className="secretaryQuestion" key={item.key} open={open === item.key}
        onToggle={event => { if (event.currentTarget.open) setOpen(item.key); else setOpen(id => id === item.key ? "" : id); }}>
        <summary>{item.question.slice(0, 220)} · {item.taskId ?? item.key.split(":")[1]} · {item.decided ? "решение принято" : "обсуждение"}</summary>
        {open === item.key && <DecisionDialogue apiBase={apiBase} questionKey={item.key} question={item.question} readOnly />}
      </details>)}
    </div>}
  </details>;
}
