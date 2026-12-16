import type { AgentIdentity, AgentTask, TaskEvent } from "./types";
import type { AgentOpsStore } from "./store";

export type ObservabilityQuery = { taskId?: string; agentId?: string; state?: string; limit?: number };
export type ObservabilityEvent = TaskEvent & { taskId: string; agentId: string; state: string };

/** Read-only projection of the existing task/event journal. It deliberately does not
 * persist a second graph: the journal remains the only source of truth. */
export class AgentOpsObservability {
  constructor(private readonly store: AgentOpsStore) {}

  async snapshot(identity: AgentIdentity, query: ObservabilityQuery = {}) {
    const limit = Math.min(5000, Math.max(1, query.limit ?? 1000));
    const tasks = (await this.store.loadTasks())
      .filter(task => canRead(task, identity))
      .filter(task => !query.taskId || task.id === query.taskId)
      .filter(task => !query.agentId || task.agentId === query.agentId)
      .filter(task => !query.state || task.state === query.state);
    const events: ObservabilityEvent[] = [];
    for (const task of tasks) for (const event of await this.store.readEvents(task.id, limit)) {
      events.push({ ...redactEvent(event), taskId: task.id, agentId: task.agentId, state: task.state });
    }
    events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const selected = events.slice(-limit);
    const nodes = new Map<string, { id: string; kind: string; label: string; taskId?: string; agentId?: string; state?: string }>();
    const edges: Array<{ source: string; target: string; type: string; at: string; message: string }> = [];
    for (const task of tasks) {
      const taskNode = `task:${task.id}`;
      nodes.set(taskNode, { id: taskNode, kind: "task", label: task.title, taskId: task.id, agentId: task.agentId, state: task.state });
      const agentNode = `agent:${task.agentId}`;
      nodes.set(agentNode, { id: agentNode, kind: "agent", label: task.agentId, agentId: task.agentId });
      edges.push({ source: agentNode, target: taskNode, type: "owns", at: task.createdAt, message: "task created" });
      for (const event of selected.filter(item => item.taskId === task.id)) {
        const target = event.data?.tool && typeof event.data.tool === "string" ? `tool:${event.data.tool}` : taskNode;
        if (target.startsWith("tool:")) nodes.set(target, { id: target, kind: "tool", label: target.slice(5) });
        edges.push({ source: taskNode, target, type: event.type, at: event.at, message: event.message });
      }
    }
    return { generatedAt: new Date().toISOString(), filters: query, nodes: [...nodes.values()], edges, timeline: selected };
  }
}

function canRead(task: AgentTask, identity: AgentIdentity): boolean {
  return identity.kind === "owner" || task.agentId === identity.id || task.chain.agents.includes(identity.id) || task.id === identity.taskId;
}

function redactEvent(event: TaskEvent): TaskEvent {
  const data = event.data ? JSON.parse(JSON.stringify(event.data, (key, value) => /token|secret|password|api.?key|authorization/i.test(key) ? "[REDACTED]" : value)) : undefined;
  return { ...event, message: event.message.replace(/(token|secret|password|api[_-]?key|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]"), ...(data ? { data } : {}) };
}
