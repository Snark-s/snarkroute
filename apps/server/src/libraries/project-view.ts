import type { ProjectFile, ProjectLocation } from "./project-sources";

export type ProjectCardChange = { at: string; field: string; from?: string; to?: string };
/** The owner's own words about the project; the folder's documents stay as they are. */
export type ProjectCard = {
  description?: string; status?: "idea" | "active" | "paused" | "done" | "archive"; priority?: "low" | "normal" | "high" | "urgent"; deadline?: string;
  /** Other folders of the same work, and separate files, by their full paths. */
  folders?: string[]; files?: string[]; apps?: string[]; updatedAt?: string; log: ProjectCardChange[];
};
/** A task that touched the file. «created»: the file was absent when that attempt started. */
export type FileOrigin = { taskId: string; title: string; attempt: number; at: string; created?: boolean };
export type ProjectMaterial = ProjectFile & { /** Named by the owner; the path is full. */ attached?: true; missing?: true; tracked?: boolean; changed?: boolean; origins?: FileOrigin[] };
export type ProjectRun = { taskId: string; title: string; n: number; executor: string; model?: string; outcome: string; at: string; minutes?: number; files: number };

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
  files: ProjectMaterial[];
  card: ProjectCard;
  /** Every attempt of the project's tasks, newest first: what was tried, with what and how it ended. */
  runs: ProjectRun[]; totalRuns: number;
  executors: Array<{ executor: string; tasks: number; attempts: number; accepted: number; lastAt: string }>;
  money: { recordedUsd: number; priced: number; attempts: number };
  commits: Array<{ id: string; at: string; author: string; title: string }>;
  tasks: ProjectHistoryRow[];
  totalTasks: number;
  canvas?: { nodes: number; types: string[] };
};
