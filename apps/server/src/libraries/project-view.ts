import type { ProjectFile, ProjectLocation } from "./project-sources";

export type ProjectEntry = { label: string; source: string; text: string; taskId?: string };
export type ProjectHistoryRow = {
  id: string; title: string; state: string; updatedAt: string; attempts: number; executor?: string;
  outcome?: string; failureClass?: string; result?: string; files?: string[]; cost?: number;
};

export type ProjectView = {
  project: ProjectLocation;
  entries: ProjectEntry[];
  prompt: string;
  warnings: string[];
  files: ProjectFile[];
  tasks: ProjectHistoryRow[];
  totalTasks: number;
  canvas?: { nodes: number; types: string[] };
};
