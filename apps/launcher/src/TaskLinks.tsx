import { progressText, signalText, taskUrl, type QueueTask, type TaskRelations } from "./tasksModel";

export function ProgressNote({ task, when }: {
  task: Pick<QueueTask, "state" | "lastProgress" | "lastSignal" | "executorState">; when?: (at: string) => string;
}) {
  const text = progressText(task, when), signal = signalText(task, when);
  return text || signal ? <small className="taskProgress">{signal ? <>{signal}<br /></> : null}{text}</small> : null;
}

export function TaskLinks({ relations, labels, parentId }: {
  relations?: TaskRelations; labels: Record<string, string>; parentId?: string;
}) {
  const parent = relations?.parent;
  const id = relations ? parent?.id : parentId;
  const children = relations?.children ?? [];
  if (!id && !children.length) return null;
  return <div className="taskRelations">
    {id ? <a href={taskUrl(id)}>Исходное поручение{parent ? " · " + parent.title : ""}</a> : null}
    {children.length ? <details>
      <summary>Подзадачи ({children.length})</summary>
      <ul>{children.map(child => <li key={child.id}>
        <a href={taskUrl(child.id)}>{child.title}</a> · {labels[child.state] ?? child.state}
      </li>)}</ul>
    </details> : null}
  </div>;
}
