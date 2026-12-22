/** «Быстрый доступ» of the Today page: what the owner really opened in this browser. No server copy, no background reads. */
export type Shortcut = { id: string; title: string };
export type AppUse = Shortcut & { count: number; at: number };
export type Shortcuts = { projects: Shortcut[]; tools: Shortcut[]; apps: AppUse[] };

const KEY = "snarkroute.workshop.shortcuts.v1";
export const SHORTCUTS_EVENT = "snarkroute:shortcuts-changed";

const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(item => item && typeof item === "object" && typeof item.id === "string" && typeof item.title === "string") : [];

export function parseShortcuts(raw: string | null): Shortcuts {
  let value: Record<string, unknown> = {};
  try { value = JSON.parse(raw ?? "{}") ?? {}; } catch { /* damaged or old state */ }
  const plain = (item: Record<string, unknown>) => ({ id: item.id as string, title: item.title as string });
  return { projects: rows(value.projects).map(plain).slice(0, 8), tools: rows(value.tools).map(plain).slice(0, 12),
    apps: rows(value.apps).map(item => ({ ...plain(item), count: Math.max(1, Number(item.count) || 1), at: Number(item.at) || 0 })).slice(0, 40) };
}

export function withProject(state: Shortcuts, project: Shortcut): Shortcuts {
  return { ...state, projects: [project, ...state.projects.filter(item => item.id !== project.id)].slice(0, 8) };
}
export function withApp(state: Shortcuts, app: Shortcut, now = Date.now()): Shortcuts {
  const known = state.apps.find(item => item.id === app.id);
  return { ...state, apps: [{ ...app, count: (known?.count ?? 0) + 1, at: now }, ...state.apps.filter(item => item.id !== app.id)] };
}
/** Often used first; equal counts by the latest use. */
export const frequentApps = (state: Shortcuts, limit = 6) => [...state.apps].sort((a, b) => b.count - a.count || b.at - a.at).slice(0, limit);

export function readShortcuts(): Shortcuts {
  try { return parseShortcuts(localStorage.getItem(KEY)); } catch { return parseShortcuts(null); }
}
export function updateShortcuts(change: (state: Shortcuts) => Shortcuts): void {
  const before = readShortcuts(), next = change(before);
  if (JSON.stringify(before) === JSON.stringify(next)) return;
  try { localStorage.setItem(KEY, JSON.stringify(next)); window.dispatchEvent(new Event(SHORTCUTS_EVENT)); } catch { /* private browsing */ }
}
