import { useWorkshopActive } from "./workshopActivity";
import { useEffect, useState } from "react";
import { ownerHeaders } from "./AgentOpsPanel";
import { DecisionDialogue } from "./DecisionDialogue";

type Item = { key: string; question: string; taskId?: string; decided: boolean; messages: number; updatedAt: string };
export function TaskDiscussionArchive({ apiBase }: { apiBase: string }) {
  const [items, setItems] = useState<Item[]>([]), [open, setOpen] = useState<Record<string, boolean>>({});
  const pollingActive = useWorkshopActive();
  useEffect(() => { if (!pollingActive) return;
    let alive = true;
    const load = async () => {
      try {
        const response = await fetch(`${apiBase}/api/agent-ops/secretary/discussions`, { headers: await ownerHeaders(), signal: AbortSignal.timeout(15_000) });
        if (!response.ok) return;
        const body = await response.json() as { discussions: Item[] };
        if (alive) setItems(body.discussions.filter(i => i.key.startsWith("task:") && (i.decided || i.messages > 0)));
      } catch { /* Live question panels already surface authorization/connectivity errors. */ }
    };
    void load(); const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 60_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [apiBase, pollingActive]);
  if (!items.length) return null;
  return <details className="secretaryArchive"><summary>Сохранённые обсуждения задач ({items.length})</summary><div className="secretaryArchiveList">{items.map(item => <details className="secretaryQuestion" key={item.key} onToggle={event => { const expanded = event.currentTarget.open; setOpen(current => ({ ...current, [item.key]: expanded })); }}><summary>{item.question.slice(0, 220)} · {item.taskId} · {item.decided ? "решение принято" : "обсуждение"}</summary>{open[item.key] ? <DecisionDialogue apiBase={apiBase} questionKey={item.key} question={item.question} readOnly /> : null}</details>)}</div></details>;
}
