import type { WorkshopProject } from "./WorkshopProjects";

export type ProjectLink = { workspace?: string; projectId?: string; project?: string };
export const projectPreset = (project: WorkshopProject) => ({
  projectId: project.id, project: project.title || project.name || project.path, workspace: project.path,
});

export function projectPayload({ projectId, workspace }: ProjectLink) {
  return { ...(workspace ? { workspace } : {}), ...(projectId ? { projectId } : {}) };
}

export function detachProject<T extends ProjectLink>(draft: T) {
  const { projectId, project, workspace, ...rest } = draft;
  return rest;
}

export function projectFilePath(base: string, file: string) {
  if (/[:\\\x00-\x1f]/.test(file) || file.split("/").some(part => !part || part === ".." || part === ".")) return;
  const separator = base.includes("\\") ? "\\" : "/";
  return base.replace(/[\\/]+$/, "") + separator + file.replaceAll("/", separator);
}
