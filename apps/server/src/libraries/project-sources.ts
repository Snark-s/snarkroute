import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";

export type ProjectFile = { path: string; kind: "reference" | "media" | "route" | "document"; modified: string };
export type ProjectDocument = { path: string; text: string };
export type ProjectLocation = { id: string; path: string; title: string };
export type ProjectCatalog = () => Promise<ProjectLocation[]>;

// Do not use the recursive image catalogue here. A brief is a bounded sample, even on a large share.
const folders = /^(?:docs|references?|assets|materials|routes|results|output|документы|референсы|материалы|маршруты|результаты)$/i;
const brief = /^(?:project|brief|readme|requirements|decisions|spec|references|changelog|проект|задание|бриф|требования|решения|референсы|история)\.(?:md|txt)$/i;
const privateName = /(?:^\.|[\x00-\x1f\\/:]|password|secret|credentials|(?:^|[-_. ])(?:token|key|private|пароли|секреты)(?:[-_. ]|$))/i;
export const privateFile = (name: string) => privateName.test(name);
const MAX_DOC_BYTES = 64 * 1024;
const MAX_ENTRIES = 160;
const MAX_FILES = 96;
const MAX_DOCS = 12;

export function fileKind(path: string): ProjectFile["kind"] | undefined {
  if (/\.(?:route|orp|opt)(?:\.(?:json|ya?ml))?$/i.test(path)) return "route";
  if (/\.(?:md|txt|pdf|docx|xlsx|pptx)$/i.test(path)) return "document";
  if (/\.(?:png|jpe?g|webp|gif|tiff?|psd|psb|ai|svg|mp4|mov|webm|wav|mp3|ogg|flac|blend|glb|gltf|fbx|obj|stl|aep|prproj|toe|drp|c4d)$/i.test(path)) {
    return /^(?:references?|референсы)\//i.test(path) ? "reference" : "media";
  }
}

// The directory and all children are selected by the server. Never take a filename from a request.
export async function readSmall(path: string, limit = MAX_DOC_BYTES) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > limit || relative(path, await realpath(path))) throw new Error("Unavailable file");
  const file = await open(path, "r");
  try {
    const checked = await file.stat();
    if (checked.ino !== info.ino || checked.dev !== info.dev || checked.size > limit) throw new Error("File changed");
    const data = Buffer.alloc(checked.size);
    if ((await file.read(data, 0, data.length, 0)).bytesRead !== data.length) throw new Error("Incomplete file");
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } finally { await file.close(); }
}

export async function collectProjectSources(project: ProjectLocation, catalog: ProjectLocation[]) {
  const root = resolve(project.path);
  const warnings = new Set<string>();
  const files: ProjectFile[] = [], documents: ProjectDocument[] = [];
  const subdirs: string[] = [];
  let canvas: { nodes: number; types: string[] } | undefined;
  const partial = "Показана часть материалов. Достигнут предел просмотра.";
  async function scan(name: string) {
    const dir = join(root, name);
    try {
      if (name) {
        if (catalog.some(item => !relative(item.path, dir))) return;
        if (relative(dir, await realpath(dir))) { warnings.add("Папка-ссылка пропущена."); return; }
        // A nested library can be absent from the registry.
        if (await lstat(join(dir, "snark.library.json")).then(() => true, error => {
          if (error.code === "ENOENT") return false;
          throw error;
        })) return;
      }
      let seen = 0;
      for await (const entry of await opendir(dir)) {
        if (++seen > MAX_ENTRIES || files.length >= MAX_FILES) { warnings.add(partial); break; }
        if (privateName.test(entry.name) || entry.name.length > 180) continue;
        if (entry.isSymbolicLink()) { warnings.add("Ссылки на файлы и папки пропущены."); continue; }
        if (!name && entry.isDirectory() && folders.test(entry.name)) {
          if (subdirs.length < 10) subdirs.push(entry.name); else warnings.add(partial);
        }
        if (!entry.isFile()) continue;
        const path = name ? name + "/" + entry.name : entry.name;
        const kind = fileKind(path);
        if (!kind) continue;
        try {
          const info = await lstat(join(dir, entry.name));
          if (info.isFile() && info.nlink === 1) files.push({ path, kind, modified: info.mtime.toISOString() });
        } catch { warnings.add("Некоторые файлы недоступны."); }
      }
    } catch { warnings.add("Не удалось прочитать список материалов."); }
  }

  await scan("");
  for (const name of subdirs.sort()) await scan(name);
  files.sort((a, b) => b.modified.localeCompare(a.modified) || a.path.localeCompare(b.path));
  // Read project documentation only. Other documents and binary assets contribute names, never file bodies.
  const docs = files.filter(file => brief.test(basename(file.path)) && (!file.path.includes("/") || /^(docs|документы)\//i.test(file.path)));
  if (docs.length > MAX_DOCS) warnings.add(partial);
  for (const doc of docs.slice(0, MAX_DOCS)) {
    try {
      const text = await readSmall(join(root, doc.path));
      if (text.includes("\0")) throw new Error("Binary");
      documents.push({ path: doc.path, text });
    } catch { warnings.add("Пропущен недоступный или крупный документ · " + doc.path); }
  }
  try {
    const manifest = JSON.parse(await readSmall(join(root, "snark.library.json")));
    if (manifest.id !== project.id || manifest.format !== "snarkroute.library") throw new Error("Library changed");
    if (manifest.canvas) {
      if (manifest.canvas !== "canvas.json") throw new Error("Custom canvas");
      const content = JSON.parse(await readSmall(join(root, "canvas.json"), 512 * 1024));
      if (content.format !== "snarkroute.canvas" || !Array.isArray(content.nodes)) throw new Error("Invalid canvas");
      const types = new Set<string>();
      for (const node of content.nodes.slice(0, 100)) {
        if (typeof node?.type === "string" && /^[a-z0-9.-]{1,40}$/i.test(node.type)) types.add(node.type);
      }
      canvas = { nodes: content.nodes.length, types: [...types].slice(0, 8) };
    }
  } catch { warnings.add("Нет достоверных сведений о Живом холсте."); }
  return { files, documents, warnings: [...warnings], canvas };
}

/** Re-open only a route enumerated inside this library. Never interpret the request as a local path. */
export async function readProjectRoute(project: ProjectLocation, catalog: ProjectLocation[], name: unknown) {
  const { files } = await collectProjectSources(project, catalog);
  const route = files.find(file => file.kind === "route" && file.path === name);
  if (!route) return undefined;
  return { filename: basename(route.path), text: await readSmall(join(project.path, route.path), 1024 * 1024) };
}
